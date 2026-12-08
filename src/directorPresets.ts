import type { AppState, InputMode, Pace, ShotMode, Workflow } from './types';

export const cameraTermOptions = [
  '缓慢推镜',
  '拉远揭示',
  '摇镜头',
  '升降镜头',
  '360度环绕',
  '手持呼吸感',
  '希区柯克变焦',
  'FPV穿越机',
  'POV主观视角',
  '斯坦尼康跟随',
  '快速甩镜',
  '极速急推',
  '跟踪镜头',
  '移焦',
  '航拍',
  '微距特写',
  '子弹时间',
  '低角度仰拍',
  '高角度俯拍',
  '荷兰角',
  '分屏效果',
];

export const lightingTermOptions = [
  '黄金时刻',
  '蓝色时刻',
  '霓虹noir',
  '丁达尔效应',
  '剪影效果',
  '伦勃朗光',
  '正午强光',
  '阴天柔光',
  '影棚柔光',
  '篝火烛光',
  '生物发光',
  '迷雾朦胧',
  '雨夜湿润',
  '雪景冷调',
  '月光冷色',
  '镜头光晕',
  '逆光轮廓',
];

export type DirectorSettingsSnapshot = {
  directorWorkflow: Workflow;
  directorInputMode: InputMode;
  shotMode: ShotMode;
  shotCount: number;
  pace: Pace;
  aspectRatio: string;
  resolution: string;
  audioMode: 'stereo' | 'none';
  styleId: string;
  ruleSetId: string;
  converterId: string;
  directorStyleId: string;
  directorCategory: string;
  directorStyleName: string;
  directorStyleSummary: string;
  cameraTerms: string[];
  lightingTerms: string[];
  visualStyle: string;
  extraRequirement: string;
  selectedAssetIds: string[];
};

export const directorSettingsFingerprint = (input: {
  directorWorkflow: Workflow;
  directorInputMode: InputMode;
  shotMode: ShotMode;
  shotCount: number;
  pace: Pace;
  aspectRatio: string;
  resolution: string;
  audioMode: 'stereo' | 'none';
  styleId: string;
  ruleSetId: string;
  converterId: string;
  directorStyleId: string;
  directorCategory: string;
  directorStyleName: string;
  directorStyleSummary: string;
  cameraTerms: string[];
  lightingTerms: string[];
  visualStyle: string;
  extraRequirement: string;
  selectedAssetIds: string[];
  textApi: AppState['settings']['textApi'];
}): string =>
  JSON.stringify([
    input.directorWorkflow,
    input.directorInputMode,
    input.shotMode,
    input.shotCount,
    input.pace,
    input.aspectRatio,
    input.resolution,
    input.audioMode,
    input.styleId,
    input.ruleSetId,
    input.converterId,
    input.directorStyleId,
    input.cameraTerms,
    input.lightingTerms,
    input.visualStyle,
    input.extraRequirement,
    input.selectedAssetIds,
    input.textApi.enabled,
    input.textApi.provider,
    input.textApi.baseUrl,
    input.textApi.model,
    input.textApi.temperature,
    input.textApi.maxTokens,
    input.textApi.vision,
    input.directorCategory,
    input.directorStyleName,
    input.directorStyleSummary,
  ]);

/**
 * The fingerprint deliberately remains a compact persistence contract. On
 * reload, however, the UI must restore the exact values that were confirmed;
 * otherwise the first storyboard/segment can masquerade as the full-film
 * settings and invalidate the gate. Keep parsing defensive for older data.
 */
export const parseDirectorSettingsFingerprint = (
  fingerprint: unknown,
): Partial<DirectorSettingsSnapshot> => {
  if (typeof fingerprint !== 'string' || !fingerprint.trim()) return {};
  try {
    const values = JSON.parse(fingerprint) as unknown;
    if (!Array.isArray(values)) return {};
    const [
      directorWorkflow,
      directorInputMode,
      shotMode,
      shotCount,
      pace,
      aspectRatio,
      resolution,
      audioMode,
      styleId,
      ruleSetId,
      converterId,
      directorStyleId,
      cameraTerms,
      lightingTerms,
      visualStyle,
      extraRequirement,
      selectedAssetIds,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      directorCategory,
      directorStyleName,
      directorStyleSummary,
    ] = values;
    const snapshot: Partial<DirectorSettingsSnapshot> = {};
    if (directorWorkflow === 'drama' || directorWorkflow === 'action' || directorWorkflow === 'grid') {
      snapshot.directorWorkflow = directorWorkflow;
    }
    if (
      directorInputMode === 'text'
      || directorInputMode === 'reference'
      || directorInputMode === 'text_reference'
    ) {
      snapshot.directorInputMode = directorInputMode;
    }
    if (shotMode === 'auto' || shotMode === 'exact') snapshot.shotMode = shotMode;
    if (typeof shotCount === 'number' && Number.isFinite(shotCount)) {
      snapshot.shotCount = Math.max(1, Math.min(900, Math.floor(shotCount)));
    }
    if (pace === 'slow' || pace === 'standard' || pace === 'tight' || pace === 'fast') {
      snapshot.pace = pace;
    } else if (pace === 'intense') {
      snapshot.pace = 'tight';
    }
    if (typeof aspectRatio === 'string' && aspectRatio.trim()) snapshot.aspectRatio = aspectRatio;
    if (typeof resolution === 'string' && resolution.trim()) snapshot.resolution = resolution;
    if (audioMode === 'stereo' || audioMode === 'none') snapshot.audioMode = audioMode;
    if (typeof styleId === 'string' && styleId.trim()) snapshot.styleId = styleId;
    if (typeof ruleSetId === 'string' && ruleSetId.trim()) snapshot.ruleSetId = ruleSetId;
    if (typeof converterId === 'string' && converterId.trim()) snapshot.converterId = converterId;
    if (typeof directorStyleId === 'string') snapshot.directorStyleId = directorStyleId;
    if (typeof directorCategory === 'string') snapshot.directorCategory = directorCategory;
    if (typeof directorStyleName === 'string') snapshot.directorStyleName = directorStyleName;
    if (typeof directorStyleSummary === 'string') snapshot.directorStyleSummary = directorStyleSummary;
    if (Array.isArray(cameraTerms)) {
      snapshot.cameraTerms = cameraTerms.filter((item): item is string => typeof item === 'string');
    }
    if (Array.isArray(lightingTerms)) {
      snapshot.lightingTerms = lightingTerms.filter((item): item is string => typeof item === 'string');
    }
    if (typeof visualStyle === 'string') snapshot.visualStyle = visualStyle;
    if (typeof extraRequirement === 'string') snapshot.extraRequirement = extraRequirement;
    if (Array.isArray(selectedAssetIds)) {
      snapshot.selectedAssetIds = selectedAssetIds.filter((item): item is string => typeof item === 'string');
    }
    return snapshot;
  } catch {
    return {};
  }
};
