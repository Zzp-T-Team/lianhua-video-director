#!/usr/bin/env python3
"""Adaptive low-VRAM launcher for MiniMax-H3 on shared H200 clusters.

Delegates all argument parsing, pipeline construction, LoRA loading, and
inference execution to the stock ``inference_minimax_h3.py`` in the working
directory (or ``MINIMAX_H3_REPO_DIR``). When the target GPU already has plenty
of free memory (>= 88 GiB by default), stock behavior is kept unchanged. When
co-scheduled workloads leave less free VRAM (e.g., 24-87 GiB), this wrapper
attaches Diffusers ``apply_group_offloading`` to Qwen3-VL ``text_encoder`` and
the active DiT transformer so each clip runs inside ~12-22 GiB peak VRAM.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import torch
from diffusers.hooks import apply_group_offloading

REPO_DIR = Path(os.environ.get("MINIMAX_H3_REPO_DIR") or os.getcwd()).resolve()
if str(REPO_DIR) not in sys.path:
    sys.path.insert(0, str(REPO_DIR))

import inference_minimax_h3 as stock  # noqa: E402


GROUP_OFFLOAD_THRESHOLD_GIB = float(os.environ.get("H3_GROUP_OFFLOAD_THRESHOLD_GIB", "88"))
DEFAULT_BLOCKS_PER_GROUP = int(os.environ.get("H3_GROUP_OFFLOAD_BLOCKS", "1"))
USE_STREAM = os.environ.get("H3_GROUP_OFFLOAD_STREAM", "1") != "0"


def _free_vram_gib(device: str) -> float:
    if not torch.cuda.is_available() or not str(device).startswith("cuda"):
        return 0.0
    idx = 0
    if ":" in str(device):
        try:
            idx = int(str(device).split(":", 1)[1])
        except ValueError:
            idx = 0
    free_bytes, _total_bytes = torch.cuda.mem_get_info(idx)
    return free_bytes / (1024**3)


_orig_load_pipeline = stock.load_pipeline


def _adaptive_load_pipeline(args, context, workflow, fsdp_mesh=None):
    free_gib = _free_vram_gib(args.device)
    needs_group_offload = (not args.fsdp2) and (not args.no_cpu_offload) and (free_gib < GROUP_OFFLOAD_THRESHOLD_GIB)
    if needs_group_offload:
        # Leave small reserve margin so VAE (~10 GiB) & audio VAE can still mount cleanly.
        if free_gib < 60.0:
            args.memory_reserve_margin = "6GB"
    pipe = _orig_load_pipeline(args, context, workflow, fsdp_mesh=fsdp_mesh)
    if hasattr(pipe, "vae"):
        if hasattr(pipe.vae, "enable_tiling"):
            pipe.vae.enable_tiling()
        if hasattr(pipe.vae, "enable_slicing"):
            pipe.vae.enable_slicing()
    if not needs_group_offload:
        print(f"[adaptive-h3] free={free_gib:.1f} GiB >= {GROUP_OFFLOAD_THRESHOLD_GIB:.0f} GiB -> stock component offload", flush=True)
        return pipe

    onload_dev = torch.device(args.device if ":" in str(args.device) else "cuda:0")
    offload_dev = torch.device("cpu")
    _tname, active_transformer = stock.get_active_transformer(pipe, workflow)

    # Offload Qwen3-VL via leaf_level with CUDA streams because encoders.py calls
    # `text_encoder.model(...)` and `get_input_embeddings()(input_ids)` directly
    # without invoking `language_model.forward(...)`.
    # ComponentsManager skips `.to(gpu)` once `_is_group_offload_enabled(pipe.text_encoder)` is True.
    te_model = getattr(pipe.text_encoder, "model", pipe.text_encoder)
    apply_group_offloading(
        te_model,
        onload_device=onload_dev,
        offload_device=offload_dev,
        offload_type="leaf_level",
        use_stream=USE_STREAM,
        non_blocking=True,
    )
    apply_group_offloading(
        active_transformer,
        onload_device=onload_dev,
        offload_device=offload_dev,
        offload_type="block_level",
        num_blocks_per_group=DEFAULT_BLOCKS_PER_GROUP,
        use_stream=USE_STREAM,
        non_blocking=True,
    )
    print(
        f"[adaptive-h3] free={free_gib:.1f} GiB < {GROUP_OFFLOAD_THRESHOLD_GIB:.0f} GiB -> "
        f"block group offload active (blocks={DEFAULT_BLOCKS_PER_GROUP}, stream={USE_STREAM}, margin={args.memory_reserve_margin})",
        flush=True,
    )
    return pipe


stock.load_pipeline = _adaptive_load_pipeline


if __name__ == "__main__":
    stock.main()
