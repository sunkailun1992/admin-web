import { useTranslation } from 'react-i18next';
import { Notice } from '../../components/Notice.tsx';
import { Section } from '../../components/Section.tsx';
import type { RagIngestionTaskVO } from '../../services/types.ts';
import { IngestionProgress } from './IngestionProgress.tsx';

/**
 * 文档列表上方的任务面板：处理中、失败和图谱缺行还没收起的文件，刷新页面后还在；没有任务时不占位，
 * 一次都没读到时说一声。看着处理完的那几份留到收起或离开页面，好让人看到结果。
 */
export function IngestionPanel({
  tasks,
  stale,
  onRetry,
  onDismiss,
  onHide,
}: {
  tasks: readonly RagIngestionTaskVO[];
  /** 最近一次没读到，显示的是上一次的结果。 */
  stale: boolean;
  onRetry: (task: RagIngestionTaskVO) => Promise<void>;
  onDismiss: (task: RagIngestionTaskVO) => Promise<void>;
  onHide: (task: RagIngestionTaskVO) => void;
}) {
  const { t } = useTranslation('rag');
  if (tasks.length === 0)
    return stale ? (
      <Notice tone="warning" title={t('ingestion.unreadable')} />
    ) : null;
  return (
    <Section
      title={t('ingestion.panel')}
      description={stale ? t('ingestion.stale') : undefined}
    >
      <ul className="rag:flex rag:flex-col rag:gap-2">
        {tasks.map((task) => (
          <li key={task.id}>
            <IngestionProgress
              task={task}
              onRetry={onRetry}
              onDismiss={onDismiss}
              onHide={onHide}
            />
          </li>
        ))}
      </ul>
    </Section>
  );
}
