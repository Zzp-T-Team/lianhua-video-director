export interface ScheduledSegmentTask<TItem> {
  sceneCutGroupId: string;
  orderIndex: number;
  item: TItem;
}

/**
 * Execute scene groups in parallel (bounded by `gpuIds.length` and `maxConcurrency`),
 * while running segments inside the same `sceneCutGroupId` strictly sequentially
 * so each segment can extract and chain from the previous segment's real tail frame.
 */
export const runSceneChains = async <TItem, TResult>(options: {
  tasks: ScheduledSegmentTask<TItem>[];
  gpuIds: number[];
  maxConcurrency: number;
  execute: (
    item: TItem,
    context: { gpuId: number; previousResult?: TResult; indexInScene: number },
  ) => Promise<TResult>;
}): Promise<TResult[]> => {
  const { tasks, execute } = options;
  if (!tasks.length) return [];

  // Preserve original encounter order of scene groups and sequential order inside each group
  const groupOrder: string[] = [];
  const groups = new Map<string, ScheduledSegmentTask<TItem>[]>();
  for (const task of [...tasks].sort((a, b) => a.orderIndex - b.orderIndex)) {
    let list = groups.get(task.sceneCutGroupId);
    if (!list) {
      list = [];
      groups.set(task.sceneCutGroupId, list);
      groupOrder.push(task.sceneCutGroupId);
    }
    list.push(task);
  }

  const gpuPool = options.gpuIds.length > 0 ? [...options.gpuIds] : [0];
  const workerCount = Math.max(1, Math.min(options.maxConcurrency, gpuPool.length, groupOrder.length));
  const resultsByOrder = new Map<number, TResult>();
  let nextGroupIdx = 0;

  const worker = async (workerIdx: number): Promise<void> => {
    const gpuId = gpuPool[workerIdx % gpuPool.length];
    while (true) {
      const idx = nextGroupIdx++;
      if (idx >= groupOrder.length) break;
      const groupId = groupOrder[idx];
      const chain = groups.get(groupId) || [];
      let prevResult: TResult | undefined;
      for (let i = 0; i < chain.length; i++) {
        const current = chain[i];
        const res = await execute(current.item, {
          gpuId,
          previousResult: prevResult,
          indexInScene: i,
        });
        resultsByOrder.set(current.orderIndex, res);
        prevResult = res;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, (_, i) => worker(i)));

  return [...tasks]
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .map((task) => resultsByOrder.get(task.orderIndex)!);
};
