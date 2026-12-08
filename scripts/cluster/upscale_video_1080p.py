#!/usr/bin/env python3
"""Zero-dependency PyTorch GPU video super-resolution to exact 1080x1920 (9:16)."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F


class SRVGGNetCompact(nn.Module):
    """Exact architecture for realesr-general-x4v3 / realesr-general-wdn-x4v3."""

    def __init__(self, num_in_ch: int = 3, num_out_ch: int = 3, num_feat: int = 64, num_conv: int = 32, upscale: int = 4):
        super().__init__()
        self.upscale = upscale
        self.body = nn.ModuleList([nn.Conv2d(num_in_ch, num_feat, 3, 1, 1), nn.PReLU(num_parameters=num_feat)])
        for _ in range(num_conv):
            self.body.append(nn.Conv2d(num_feat, num_feat, 3, 1, 1))
            self.body.append(nn.PReLU(num_parameters=num_feat))
        self.body.append(nn.Conv2d(num_feat, num_out_ch * upscale * upscale, 3, 1, 1))
        self.upsampler = nn.PixelShuffle(upscale)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        out = x
        for layer in self.body:
            out = layer(out)
        return self.upsampler(out) + F.interpolate(x, scale_factor=self.upscale, mode="nearest")


def _extract_state(path: Path) -> dict[str, torch.Tensor]:
    ckpt = torch.load(str(path), map_location="cpu", weights_only=True)
    if isinstance(ckpt, dict):
        return ckpt.get("params") or ckpt.get("params_ema") or ckpt
    raise RuntimeError(f"Unexpected checkpoint structure in {path}")


def load_sr_model(model_path: Path, denoise_strength: float, device: torch.device) -> SRVGGNetCompact:
    state = _extract_state(model_path)
    wdn_path = model_path.with_name("realesr-general-wdn-x4v3.pth")
    if 0.0 < denoise_strength <= 1.0 and wdn_path.exists() and wdn_path != model_path:
        wdn_state = _extract_state(wdn_path)
        state = {k: v * (1.0 - denoise_strength) + wdn_state[k] * denoise_strength for k, v in state.items()}
    net = SRVGGNetCompact(num_in_ch=3, num_out_ch=3, num_feat=64, num_conv=32, upscale=4)
    net.load_state_dict(state, strict=True)
    net.eval().to(device)
    return net


def probe_video(ffprobe_bin: str, input_path: Path) -> tuple[int, int, str]:
    cmd = [
        ffprobe_bin,
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,avg_frame_rate,r_frame_rate",
        "-of",
        "json",
        str(input_path),
    ]
    info = json.loads(subprocess.check_output(cmd, text=True))
    stream = info["streams"][0]
    w, h = int(stream["width"]), int(stream["height"])
    fps = stream.get("avg_frame_rate")
    if not fps or fps.startswith("0/"):
        fps = stream.get("r_frame_rate") or "24/1"
    return w, h, fps


def cover_resize_and_crop(hr: torch.Tensor, target_w: int, target_h: int) -> torch.Tensor:
    _, _, cur_h, cur_w = hr.shape
    scale = max(target_w / cur_w, target_h / cur_h)
    scaled_w = max(target_w, int(round(cur_w * scale)))
    scaled_h = max(target_h, int(round(cur_h * scale)))
    resized = F.interpolate(hr.float(), size=(scaled_h, scaled_w), mode="bicubic", align_corners=False, antialias=True)
    top = (scaled_h - target_h) // 2
    left = (scaled_w - target_w) // 2
    return resized[:, :, top : top + target_h, left : left + target_w].clamp(0.0, 1.0)


def _resolve_bin(explicit: str | None, env_var: str, candidates: list[str], fallback: str) -> str:
    if explicit:
        return explicit
    env_val = os.environ.get(env_var)
    if env_val:
        return env_val
    for cand in candidates:
        found = shutil.which(cand)
        if found:
            return found
        if os.path.exists(cand):
            return cand
    return fallback


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--model-path", required=True)
    parser.add_argument("--target-width", type=int, default=1080)
    parser.add_argument("--target-height", type=int, default=1920)
    parser.add_argument("--denoise-strength", type=float, default=0.3)
    parser.add_argument("--batch-size", type=int, default=4)
    parser.add_argument("--crf", type=int, default=16)
    parser.add_argument("--ffmpeg", default=None)
    parser.add_argument("--ffprobe", default=None)
    args = parser.parse_args()

    ffmpeg_bin = _resolve_bin(args.ffmpeg, "LIANHUA_FFMPEG_PATH", ["ffmpeg", "/home/zitong/bin/ffmpeg"], "ffmpeg")
    ffprobe_bin = _resolve_bin(
        args.ffprobe,
        "LIANHUA_FFPROBE_PATH",
        ["ffprobe", "/home/zitong/miniforge3/envs/ai4m/bin/ffprobe", "/home/zitong/bin/ffprobe"],
        "ffprobe",
    )

    in_path, out_path = Path(args.input), Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    src_w, src_h, fps = probe_video(ffprobe_bin, in_path)
    device = torch.device("cuda:0" if torch.cuda.is_available() else "cpu")
    model = load_sr_model(Path(args.model_path), args.denoise_strength, device)

    reader = subprocess.Popen(
        [ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-i", str(in_path), "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
        stdout=subprocess.PIPE,
    )
    writer = subprocess.Popen(
        [
            ffmpeg_bin,
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            f"{args.target_width}x{args.target_height}",
            "-r",
            fps,
            "-i",
            "pipe:0",
            "-i",
            str(in_path),
            "-map",
            "0:v:0",
            "-map",
            "1:a?",
            "-c:v",
            "libx264",
            "-preset",
            "fast",
            "-crf",
            str(args.crf),
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "copy",
            "-movflags",
            "+faststart",
            str(out_path),
        ],
        stdin=subprocess.PIPE,
    )

    frame_bytes = src_w * src_h * 3
    use_amp = device.type == "cuda"
    batch_buf: list[np.ndarray] = []

    def flush_batch(frames: list[np.ndarray]) -> None:
        arr = np.stack(frames, axis=0)
        tensor = torch.from_numpy(arr).to(device, non_blocking=True).permute(0, 3, 1, 2).float().div_(255.0)
        with torch.inference_mode():
            if use_amp:
                with torch.amp.autocast("cuda", dtype=torch.float16):
                    hr = model(tensor)
            else:
                hr = model(tensor)
        final = cover_resize_and_crop(hr, args.target_width, args.target_height)
        out_bytes = final.mul(255.0).round().to(torch.uint8).permute(0, 2, 3, 1).contiguous().cpu().numpy().tobytes()
        assert writer.stdin is not None
        writer.stdin.write(out_bytes)

    try:
        assert reader.stdout is not None
        while True:
            raw = reader.stdout.read(frame_bytes)
            if not raw or len(raw) < frame_bytes:
                break
            batch_buf.append(np.frombuffer(raw, dtype=np.uint8).reshape((src_h, src_w, 3)))
            if len(batch_buf) >= args.batch_size:
                flush_batch(batch_buf)
                batch_buf.clear()
        if batch_buf:
            flush_batch(batch_buf)
            batch_buf.clear()
    finally:
        if reader.stdout:
            reader.stdout.close()
        if writer.stdin:
            writer.stdin.close()
    rc_read = reader.wait()
    rc_write = writer.wait()
    if rc_read != 0 or rc_write != 0:
        sys.exit(f"[upscale-1080p] FFmpeg pipe failed (reader={rc_read}, writer={rc_write})")


if __name__ == "__main__":
    main()
