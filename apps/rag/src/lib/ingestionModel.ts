import { ApiError } from '@admin-web/api';
import type { TFunction } from 'i18next';
import type {
  GraphBuildStatus,
  RagIngestionGraph,
  RagIngestionStage,
  RagIngestionStatus,
  RagIngestionTaskVO,
  RagIngestionWaitReason,
} from '../services/types.ts';
import { count, own, text } from './fields.ts';
import {
  graphBuildMeta,
  readSkippedSources,
  skippedText,
  waitForPoll,
} from './graphModel.ts';

// 文档后台处理任务的纯逻辑：读取接口数据、分步与文案的选择、轮询节奏、收不到上传响应时的查回。
// 显示文字经 rag 命名空间（ingestion.*、graph.build.missing*）。

/** 处理的四步，按先后排。 */
const STAGES: readonly RagIngestionStage[] = [
  'PARSE',
  'EMBED',
  'ACTIVATE',
  'GRAPH',
];
const STATUSES: readonly RagIngestionStatus[] = [
  'QUEUED',
  'RUNNING',
  'WAITING',
  'SUCCEEDED',
  'FAILED',
];
const WAIT_REASONS: readonly RagIngestionWaitReason[] = [
  'RATE_LIMITED',
  'UPSTREAM_UNAVAILABLE',
  'GRAPH_RETRY',
  'GRAPH_BUSY',
];

/** 有任务在解析、写入、启用时的间隔。 */
const FAST_POLL_MS = 2000;
/** 只剩图谱或等待时的间隔；没读到、过一会儿再试时也用它。 */
const SLOW_POLL_MS = 5000;

const oneOf = <T extends string>(values: readonly T[], value: unknown) =>
  values.find((item) => item === value);

/** 数量：没有或不合法按 0；给了上限就不超过它，进度不会显示成一百多。 */
function amount(value: unknown, key: string, max = Number.MAX_SAFE_INTEGER) {
  const field = own(value, key);
  return count(field) ? Math.min(field, max) : 0;
}

function readGraph(value: unknown): RagIngestionGraph | null {
  const status = text(value, 'status');
  if (!status || !Object.hasOwn(graphBuildMeta, status)) return null;
  const sourceCount = amount(value, 'sourceCount');
  return {
    status: status as GraphBuildStatus,
    sourceCount,
    processedSourceCount: amount(value, 'processedSourceCount', sourceCount),
    nodeCount: amount(value, 'nodeCount'),
    edgeCount: amount(value, 'edgeCount'),
    skippedSourceCount: amount(value, 'skippedSourceCount'),
    skippedSources: readSkippedSources(own(value, 'skippedSources')),
  };
}

/** 读一条任务；没有编号、知识库、文件名，或状态、阶段不认识的当作无效。 */
export function readRagIngestion(
  value: unknown,
): RagIngestionTaskVO | undefined {
  const id = text(value, 'id');
  const knowledgeBase = text(value, 'knowledgeBase');
  const sourceName = text(value, 'sourceName');
  const status = oneOf(STATUSES, own(value, 'status'));
  const stage = oneOf(STAGES, own(value, 'stage'));
  if (!id || !knowledgeBase || !sourceName || !status || !stage)
    return undefined;
  const totalCount = amount(value, 'totalCount');
  const documentVersion = own(value, 'documentVersion');
  return {
    id,
    knowledgeBase,
    sourceName,
    fileSize: amount(value, 'fileSize'),
    fileSha256: text(value, 'fileSha256', 64) ?? '',
    title: text(value, 'title') ?? null,
    documentCode: text(value, 'documentCode') ?? null,
    documentId: text(value, 'documentId') ?? null,
    documentVersion: count(documentVersion) ? documentVersion : null,
    status,
    stage,
    searchable: own(value, 'searchable') === true,
    reused: own(value, 'reused') === true,
    processedCount: amount(value, 'processedCount', totalCount),
    totalCount,
    waitReason: oneOf(WAIT_REASONS, own(value, 'waitReason')) ?? null,
    nextRunAt: text(value, 'nextRunAt', 64) ?? null,
    failureCode: text(value, 'failureCode', 80) ?? null,
    failureMessage: text(value, 'failureMessage', 2000) ?? null,
    retryable: own(value, 'retryable') === true,
    createdAt: text(value, 'createdAt', 64) ?? '',
    updatedAt: text(value, 'updatedAt', 64) ?? '',
    graph: readGraph(own(value, 'graph')),
  };
}

/** 读任务列表；个别无效的跳过，整个响应不是数组才算没读到。 */
export function readRagIngestions(value: unknown): RagIngestionTaskVO[] {
  if (!Array.isArray(value)) throw new Error('Invalid ingestion list');
  return value.flatMap((item: unknown) => readRagIngestion(item) ?? []);
}

/** 还没结束：排队、处理中、等待中。 */
export function isIngestionActive(task: Pick<RagIngestionTaskVO, 'status'>) {
  return task.status !== 'SUCCEEDED' && task.status !== 'FAILED';
}

/** 下一次查询隔多少毫秒；没有进行中的任务就不用再查。 */
export function ingestionPollDelay(tasks: readonly RagIngestionTaskVO[]) {
  const active = tasks.filter(isIngestionActive);
  if (active.length === 0) return undefined;
  return active.some(
    (task) => task.status !== 'WAITING' && task.stage !== 'GRAPH',
  )
    ? FAST_POLL_MS
    : SLOW_POLL_MS;
}

export type IngestionStep = {
  stage: RagIngestionStage;
  state: 'done' | 'current' | 'waiting' | 'failed' | 'todo';
  /** 只有数得出来的两步（写入、图谱）有。 */
  progress?: { processed: number; total: number };
};

/** 四步各到哪了；当前这一步再按任务状态分成进行中、等待中、没完成。 */
export function ingestionSteps(task: RagIngestionTaskVO): IngestionStep[] {
  const current = STAGES.indexOf(task.stage);
  return STAGES.map((stage, index) => ({
    stage,
    state:
      task.status === 'SUCCEEDED' || index < current
        ? 'done'
        : index > current
          ? 'todo'
          : task.status === 'FAILED'
            ? 'failed'
            : task.status === 'RUNNING'
              ? 'current'
              : 'waiting',
    progress: stageProgress(task, stage),
  }));
}

function stageProgress(task: RagIngestionTaskVO, stage: RagIngestionStage) {
  if (stage === 'EMBED' && task.totalCount > 0)
    return { processed: task.processedCount, total: task.totalCount };
  if (stage === 'GRAPH' && task.graph && task.graph.sourceCount > 0)
    return {
      processed: task.graph.processedSourceCount,
      total: task.graph.sourceCount,
    };
  return undefined;
}

export type IngestionSummary = {
  /** progress 是正在往前走；其余与页内提示的语气一致。 */
  tone: 'progress' | 'info' | 'success' | 'warning' | 'error';
  title: string;
  description?: string;
  /** 图谱没建成、又有抽不出关系的：是哪几条，另起一行。 */
  detail?: string;
};

/** 一条任务现在怎么样：先说结论，等待和失败再给原因。 */
export function describeIngestion(
  task: RagIngestionTaskVO,
  t: TFunction<'rag'>,
  locale: string,
  now = Date.now(),
): IngestionSummary {
  switch (task.status) {
    case 'QUEUED':
      return {
        tone: 'progress',
        title: t(
          task.stage === 'GRAPH'
            ? 'ingestion.titles.graphQueued'
            : 'ingestion.titles.queued',
        ),
      };
    case 'RUNNING':
      return { tone: 'progress', title: runningTitle(task, t) };
    case 'WAITING': {
      const reason = t(
        `ingestion.waiting.reasons.${task.waitReason ?? 'UNKNOWN'}`,
      );
      const time = clockTime(task.nextRunAt, now, locale);
      return {
        tone: 'info',
        title: time
          ? t('ingestion.waiting.at', { reason, time })
          : t('ingestion.waiting.later', { reason }),
        description: t(
          task.searchable
            ? 'ingestion.waiting.searchable'
            : 'ingestion.waiting.hint',
        ),
      };
    }
    case 'FAILED':
      return {
        // 文档已经能检索、只差图谱的，不按整件事失败来说。
        tone: task.searchable ? 'warning' : 'error',
        title: t(`ingestion.failures.${task.stage}`),
        description: task.failureMessage ?? t('ingestion.noReason'),
        detail: task.graph
          ? skippedText(
              task.graph.skippedSourceCount,
              task.graph.skippedSources,
              t,
            )
          : undefined,
      };
    case 'SUCCEEDED':
      return finishedSummary(task, t);
  }
}

function runningTitle(task: RagIngestionTaskVO, t: TFunction<'rag'>) {
  const progress = stageProgress(task, task.stage);
  switch (task.stage) {
    case 'PARSE':
      return t('ingestion.titles.parsing');
    case 'EMBED':
      return progress
        ? t('ingestion.titles.embedding', progress)
        : t('ingestion.titles.embeddingStarting');
    case 'ACTIVATE':
      return t('ingestion.titles.activating');
    case 'GRAPH':
      if (task.graph?.status === 'QUEUED')
        return t('ingestion.titles.graphQueued');
      return progress
        ? t('ingestion.titles.graphing', progress)
        : t('ingestion.titles.graphStarting');
  }
}

function finishedSummary(
  task: RagIngestionTaskVO,
  t: TFunction<'rag'>,
): IngestionSummary {
  const { graph } = task;
  if (graph?.status === 'CANCELLED')
    return {
      tone: 'info',
      title: t('ingestion.titles.graphCancelled'),
      description: t('ingestion.graphCancelledReason'),
    };
  if (graph && graph.skippedSourceCount > 0)
    return {
      tone: 'warning',
      title: t('ingestion.titles.graphMissing', {
        count: graph.skippedSourceCount,
      }),
      description: skippedText(
        graph.skippedSourceCount,
        graph.skippedSources,
        t,
      ),
    };
  if (task.reused)
    return { tone: 'success', title: t('ingestion.titles.reused') };
  return {
    tone: 'success',
    title: t(
      graph?.status === 'SUCCEEDED'
        ? 'ingestion.titles.finished'
        : 'ingestion.titles.searchable',
    ),
  };
}

/** 还没到的本地时刻（如 16:20）；不是今天就带上月日。已经过了、或时间无效时没有。 */
function clockTime(value: string | null, now: number, locale: string) {
  const at = new Date(value ?? '');
  if (!(at.getTime() > now)) return undefined;
  const sameDay = at.toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(locale, {
    month: sameDay ? undefined : 'numeric',
    day: sameDay ? undefined : 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
}

const newestFirst = (left: RagIngestionTaskVO, right: RagIngestionTaskVO) =>
  (Date.parse(right.createdAt) || 0) - (Date.parse(left.createdAt) || 0);

/** 换上新的一条：同一编号的，和同一知识库里同一份文件上一次的，都由它代替（服务端也这样）；新的在前。 */
export function putIngestion(
  tasks: readonly RagIngestionTaskVO[],
  task: RagIngestionTaskVO,
): RagIngestionTaskVO[] {
  const kept = tasks.filter(
    (item) =>
      item.id !== task.id &&
      (!task.fileSha256 ||
        item.fileSha256 !== task.fileSha256 ||
        item.knowledgeBase !== task.knowledgeBase),
  );
  return [...kept, task].sort(newestFirst);
}

/**
 * 查一轮。列表里没有处理完的（图谱缺行、还没收起的除外），上次还在、这次不在的按编号再查一次，
 * 才知道是处理完了还是被放弃了（传到别的知识库的任务也靠这一步）；已经处理完的不会再变，留着不查。
 */
export async function refreshIngestions(options: {
  previous: readonly RagIngestionTaskVO[];
  list: () => Promise<unknown>;
  read: (id: string) => Promise<unknown>;
}): Promise<RagIngestionTaskVO[]> {
  const listed = readRagIngestions(await options.list());
  const ids = new Set(listed.map((task) => task.id));
  const rest = await Promise.all(
    options.previous
      .filter((task) => !ids.has(task.id))
      .map(async (task) => {
        if (task.status === 'SUCCEEDED') return task;
        try {
          return readRagIngestion(await options.read(task.id)) ?? task;
        } catch (error) {
          if (error instanceof ApiError && error.status === 404)
            return undefined;
          throw error;
        }
      }),
  );
  return [...listed, ...rest.filter((task) => task !== undefined)].sort(
    newestFirst,
  );
}

/** 文档列表要不要重新读：有任务变成能检索了，或者进行中的结束了、被放弃了。 */
export function ingestionDocumentsChanged(
  previous: readonly RagIngestionTaskVO[],
  next: readonly RagIngestionTaskVO[],
) {
  const current = new Map(next.map((task) => [task.id, task]));
  return previous.some((before) => {
    const after = current.get(before.id);
    return (
      (isIngestionActive(before) && (!after || !isIngestionActive(after))) ||
      (!before.searchable && after?.searchable === true)
    );
  });
}

/** 过一会儿多半能好的失败：断网、超时、限流、服务端出错；没有权限、接口不存在的再查也一样。 */
function isTemporary(error: unknown) {
  if (!(error instanceof ApiError)) return false;
  const { status } = error;
  return (
    status === undefined || status >= 500 || status === 408 || status === 429
  );
}

/**
 * 接着查进度，直到没有进行中的任务或被取消。没读到时保留上一次结果继续查，只告诉页面这一次没读到；
 * 取消后迟到的响应不交给页面。
 */
export async function pollRagIngestions(options: {
  signal: AbortSignal;
  /** 页面上已有的任务。 */
  known: readonly RagIngestionTaskVO[];
  read: (
    previous: readonly RagIngestionTaskVO[],
    signal: AbortSignal,
  ) => Promise<RagIngestionTaskVO[]>;
  onUpdate: (
    tasks: RagIngestionTaskVO[],
    previous: readonly RagIngestionTaskVO[],
  ) => void;
  onFailure: () => void;
}): Promise<void> {
  const { signal, read, onUpdate, onFailure } = options;
  let latest = options.known;
  while (!signal.aborted) {
    let delay: number | undefined;
    try {
      const next = await read(latest, signal);
      if (signal.aborted) return;
      onUpdate(next, latest);
      latest = next;
      delay = ingestionPollDelay(latest);
    } catch (error) {
      if (signal.aborted) return;
      onFailure();
      delay =
        ingestionPollDelay(latest) ??
        (isTemporary(error) ? SLOW_POLL_MS : undefined);
    }
    if (delay === undefined) return;
    await waitForPoll(delay, signal).catch(() => undefined);
  }
}

/**
 * 文件的 SHA-256（64 位小写十六进制），与服务端算的一致。
 * 页面不是经 https 或 localhost 打开时，浏览器不提供摘要，返回 undefined。
 */
export async function fileSha256(
  file: Pick<Blob, 'arrayBuffer'>,
  { subtle }: { subtle?: Pick<SubtleCrypto, 'digest'> } = globalThis.crypto,
): Promise<string | undefined> {
  if (!subtle) return undefined;
  const digest = await subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, '0'),
  ).join('');
}

/**
 * 上传被拒绝的原因。没收到回应、没等到、服务端出错时，任务可能已经存下了，返回 undefined，要先查一下；
 * checked 表示已经查过、确实没有这份文件，这时服务端给的说法就是原因。
 */
export function uploadRejection(
  error: unknown,
  t: TFunction<'rag'>,
  checked = false,
) {
  if (!(error instanceof ApiError) || error.status === undefined)
    return undefined;
  const uncertain = error.status >= 500 || error.status === 408;
  if (uncertain && !checked) return undefined;
  // 带业务码的是服务端写给用户看的，403 有本地化的缺省说法；其余是网关或代理回的，只有英文的状态码。
  if (error.code || error.status === 403) return error.message;
  return uncertain ? undefined : t('upload.refused', { status: error.status });
}

export type UploadAttempt = {
  file: File;
  knowledgeBase: string;
  /** 开始上传的时刻（毫秒）。 */
  startedAt: number;
};

/** 浏览器与服务端的时钟允许差多少。 */
const CLOCK_SLACK_MS = 5 * 60_000;

/**
 * 没收到上传的回应时，查服务端有没有收下这份文件：查到返回那条任务，确定没有是 missing，说不准是 unknown。
 * 按文件摘要查；算不了摘要的页面改在处理中和失败的任务里按文件名与大小找，找不到时说不准。
 */
export async function findUploadedTask(
  { file, knowledgeBase, startedAt }: UploadAttempt,
  list: (params: {
    knowledgeBase: string;
    fileSha256?: string;
  }) => Promise<unknown>,
  digest: (file: File) => Promise<string | undefined> = fileSha256,
): Promise<RagIngestionTaskVO | 'missing' | 'unknown'> {
  let sha256: string | undefined;
  try {
    sha256 = await digest(file);
  } catch {
    // 选好之后文件又改过或删了，浏览器读不出来，也就不会传上去。
    return 'missing';
  }
  const tasks = readRagIngestions(
    await list({ knowledgeBase, fileSha256: sha256 }),
  );
  const task = tasks.find((item) =>
    sha256
      ? item.fileSha256 === sha256
      : item.sourceName === file.name && item.fileSize === file.size,
  );
  if (!task) return sha256 ? 'missing' : 'unknown';
  // 开始上传之前就已经结束的，不是这次传的：传到了的话，失败的会重新开始，处理完的会有新的一条或刚更新过。
  return !isIngestionActive(task) &&
    Date.parse(task.updatedAt) < startedAt - CLOCK_SLACK_MS
    ? 'missing'
    : task;
}
