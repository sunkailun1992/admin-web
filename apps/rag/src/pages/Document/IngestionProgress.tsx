import { Badge, Button, cn, ConfirmAction, Progress } from '@admin-web/ui';
import {
  Circle,
  CircleCheck,
  CircleX,
  Clock,
  FileText,
  LoaderCircle,
  RotateCcw,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Notice } from '../../components/Notice.tsx';
import {
  describeIngestion,
  ingestionSteps,
  type IngestionStep,
} from '../../lib/ingestionModel.ts';
import type { RagIngestionTaskVO } from '../../services/types.ts';

const STEP_MARKS: Record<
  IngestionStep['state'],
  { icon: LucideIcon; className: string }
> = {
  done: {
    icon: CircleCheck,
    className: 'rag:text-emerald-700 rag:dark:text-emerald-300',
  },
  current: { icon: LoaderCircle, className: 'rag:animate-spin' },
  waiting: {
    icon: Clock,
    className: 'rag:text-amber-700 rag:dark:text-amber-300',
  },
  failed: { icon: CircleX, className: 'rag:text-destructive' },
  todo: { icon: Circle, className: 'rag:opacity-60' },
};

/**
 * 一份文件的处理进度，上传侧栏与文档页的任务面板共用：先说现在怎么样，再列四步各到哪了。
 * 失败且还能重试的给“重试”，没处理完的都给“放弃”；处理完的不再列步骤，给了 onHide 时可以收起。
 */
export function IngestionProgress({
  task,
  onRetry,
  onDismiss,
  onHide,
}: {
  task: RagIngestionTaskVO;
  onRetry: (task: RagIngestionTaskVO) => Promise<void>;
  onDismiss: (task: RagIngestionTaskVO) => Promise<void>;
  onHide?: (task: RagIngestionTaskVO) => void;
}) {
  const { t, i18n } = useTranslation('rag');
  const [retrying, setRetrying] = useState(false);
  const summary = describeIngestion(task, t, i18n.language);
  const finished = task.status === 'SUCCEEDED';
  const steps = finished ? [] : ingestionSteps(task);
  const progress = steps.find((step) => step.stage === task.stage)?.progress;
  const percent = progress
    ? Math.round((progress.processed / progress.total) * 100)
    : 0;

  return (
    <div
      role="group"
      aria-label={task.sourceName}
      className="rag:flex rag:flex-col rag:gap-3 rag:rounded-lg rag:border rag:p-3"
    >
      <div className="rag:flex rag:flex-wrap rag:items-center rag:gap-2 rag:text-sm">
        <FileText aria-hidden="true" className="rag:size-4 rag:shrink-0" />
        <span className="rag:font-medium rag:break-all">{task.sourceName}</span>
        <Badge variant="secondary">{task.knowledgeBase}</Badge>
        {task.documentVersion !== null ? (
          <Badge variant="secondary">
            {t('upload.versionValue', { version: task.documentVersion })}
          </Badge>
        ) : null}
        <div className="rag:ml-auto rag:flex rag:gap-1">
          {task.status === 'FAILED' && task.retryable ? (
            <Button
              variant="outline"
              size="sm"
              disabled={retrying}
              aria-busy={retrying}
              onClick={async () => {
                setRetrying(true);
                await onRetry(task);
                setRetrying(false);
              }}
            >
              <RotateCcw aria-hidden="true" />
              {t('ingestion.retry')}
            </Button>
          ) : null}
          {finished ? null : (
            <ConfirmAction
              title={t('ingestion.dismissConfirm')}
              description={t(
                task.searchable
                  ? 'ingestion.dismissSearchableDescription'
                  : 'ingestion.dismissDescription',
              )}
              confirmText={t('ingestion.dismiss')}
              onConfirm={() => onDismiss(task)}
            >
              <Button variant="ghost" size="sm">
                {t('ingestion.dismiss')}
              </Button>
            </ConfirmAction>
          )}
          {finished && onHide ? (
            <Button variant="ghost" size="sm" onClick={() => onHide(task)}>
              {t('ingestion.hide')}
            </Button>
          ) : null}
        </div>
      </div>
      {summary.tone === 'progress' ? (
        <p className="rag:text-sm">{summary.title}</p>
      ) : (
        <Notice
          tone={summary.tone}
          title={summary.title}
          description={
            summary.detail ? (
              <>
                <p>{summary.description}</p>
                <p>{summary.detail}</p>
              </>
            ) : (
              summary.description
            )
          }
        />
      )}
      {progress ? (
        <Progress
          value={percent}
          aria-label={t(`ingestion.steps.${task.stage}`)}
          aria-valuenow={percent}
          aria-valuetext={`${progress.processed}/${progress.total}`}
        />
      ) : null}
      {steps.length > 0 ? (
        <ol
          aria-label={t('ingestion.stepsLabel')}
          className="rag:flex rag:flex-wrap rag:gap-x-4 rag:gap-y-1 rag:text-xs rag:text-muted-foreground"
        >
          {steps.map((step) => {
            const { icon: Icon, className } = STEP_MARKS[step.state];
            return (
              <li
                key={step.stage}
                aria-current={step.stage === task.stage ? 'step' : undefined}
                className="rag:flex rag:items-center rag:gap-1"
              >
                <Icon
                  aria-hidden="true"
                  className={cn('rag:size-3.5 rag:shrink-0', className)}
                />
                <span>{t(`ingestion.steps.${step.stage}`)}</span>
                {step.progress ? (
                  <span className="rag:tabular-nums">
                    {step.progress.processed}/{step.progress.total}
                  </span>
                ) : null}
                <span className="rag:sr-only">
                  {t(`ingestion.stepStates.${step.state}`)}
                </span>
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}
