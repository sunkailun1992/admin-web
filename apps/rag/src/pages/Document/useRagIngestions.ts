import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { createDocumentRequestGate } from '../../lib/documentModel.ts';
import {
  ingestionDocumentsChanged,
  pollRagIngestions,
  putIngestion,
  readRagIngestion,
  refreshIngestions,
} from '../../lib/ingestionModel.ts';
import {
  dismissRagIngestion,
  getRagIngestion,
  listRagIngestions,
  retryRagIngestion,
} from '../../services/rag.ts';
import type { RagIngestionTaskVO } from '../../services/types.ts';
import { useLatest } from './useLatest.ts';

type Loaded = {
  scope: string;
  tasks: readonly RagIngestionTaskVO[];
  /** 最近一次没读到，显示的是上一次的结果。 */
  stale: boolean;
};

const NO_TASKS: readonly RagIngestionTaskVO[] = [];

/**
 * 文档页的后台处理任务：读取处理中、失败和图谱缺行还没收起的，有进行中的就接着查；页面看不见时停，
 * 重新可见时立刻查一次。卸载、换租户、换知识库时取消，旧范围的结果不接纳。处理完的留在页面上，直到收起或离开。
 */
export function useRagIngestions({
  scope,
  knowledgeBase,
  onDocumentsChanged,
}: {
  /** 身份加知识库。 */
  scope: string;
  knowledgeBase?: string;
  /** 有任务能检索了、结束了或被放弃了，文档列表要重新读。 */
  onDocumentsChanged: () => void;
}) {
  const { t } = useTranslation('rag');
  const gate = useRef(createDocumentRequestGate());
  const mounted = useRef(false);
  const liveScope = useLatest(scope);
  const [loaded, setLoaded] = useState<Loaded>();
  // 与 loaded 同步：异步回调里要拿最新的任务，不能用发起时那次渲染的值。
  const latest = useRef<Loaded>(undefined);

  const isLive = () => mounted.current && liveScope.current === scope;
  const currentTasks = () =>
    latest.current?.scope === scope ? latest.current.tasks : NO_TASKS;
  const show = (tasks: readonly RagIngestionTaskVO[], stale = false) => {
    latest.current = { scope, tasks, stale };
    setLoaded(latest.current);
  };

  /** 立刻查一次，有进行中的接着查；同时只有一轮，新的一轮取消旧的。 */
  const poll = () => {
    if (!isLive()) return;
    gate.current.cancel();
    if (document.visibilityState === 'hidden') return;
    const request = gate.current.begin(scope);
    void pollRagIngestions({
      signal: request.signal,
      known: currentTasks(),
      read: (previous, signal) =>
        refreshIngestions({
          previous,
          list: () => listRagIngestions({ knowledgeBase }, signal),
          read: (id) => getRagIngestion(id, signal),
        }),
      onUpdate: (tasks, previous) => {
        if (!request.isCurrent(liveScope.current)) return;
        show(tasks);
        if (ingestionDocumentsChanged(previous, tasks)) onDocumentsChanged();
      },
      onFailure: () => {
        if (request.isCurrent(liveScope.current)) show(currentTasks(), true);
      },
    });
  };

  const pollForScope = useEffectEvent(() => poll());
  useEffect(() => {
    const requests = gate.current;
    const onVisibilityChange = () => pollForScope();
    mounted.current = true;
    pollForScope();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      requests.cancel();
    };
  }, [scope]);

  /** 刚传上去的任务：立刻显示，再接着查（传到别的知识库的也跟到结束）。 */
  const track = (task: RagIngestionTaskVO) => {
    if (!isLive()) return;
    show(putIngestion(currentTasks(), task));
    if (task.searchable) onDocumentsChanged();
    poll();
  };

  const retry = async (task: RagIngestionTaskVO) => {
    try {
      const updated = readRagIngestion(await retryRagIngestion(task.id));
      if (updated && isLive()) show(putIngestion(currentTasks(), updated));
    } catch {
      // 原因由请求层提示；下面重新查一次，按服务端现在的样子显示。
    }
    poll();
  };

  const remove = (task: RagIngestionTaskVO) =>
    show(currentTasks().filter((item) => item.id !== task.id));

  /** 放弃任务；失败时原因由请求层提示并向外抛，确认框保持打开。 */
  const dismiss = async (task: RagIngestionTaskVO) => {
    try {
      const dismissed = await dismissRagIngestion(task.id);
      if (!isLive()) return;
      if (dismissed !== true) {
        toast.error(t('ingestion.dismissFailed'));
        return;
      }
      toast.success(t('ingestion.dismissed'));
      remove(task);
      onDocumentsChanged();
    } finally {
      poll();
    }
  };

  /**
   * 收起处理完的。图谱缺行的服务端会一直列着，要告诉它不用再列；没告诉成的，下面重新查一次又会出现，
   * 原因由请求层提示。
   */
  const hide = (task: RagIngestionTaskVO) => {
    // 先停下还在路上的查询：它的结果里还有这一条，会把它放回来。
    gate.current.cancel();
    remove(task);
    if (!task.graph?.skippedSourceCount) {
      poll();
      return;
    }
    void dismissRagIngestion(task.id)
      .catch(() => undefined)
      .finally(poll);
  };

  const current = loaded?.scope === scope ? loaded : undefined;
  return {
    tasks: current?.tasks ?? NO_TASKS,
    stale: current?.stale ?? false,
    refresh: poll,
    track,
    retry,
    dismiss,
    hide,
  };
}
