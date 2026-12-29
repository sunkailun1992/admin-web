import type {
  RagIngestionGraph,
  RagIngestionTaskVO,
} from '../../src/services/types.ts';

/** 内容是 abc 的文件的 SHA-256（FIPS 180-2 的示例值）。 */
export const FILE_SHA256 =
  'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

/** 一条合成的处理任务，缺省正在写入 430/866。 */
export const ingestionTask = (
  overrides: Partial<RagIngestionTaskVO> = {},
): RagIngestionTaskVO => ({
  id: 'ing-1',
  knowledgeBase: 'general-knowledge',
  sourceName: '人员表.xlsx',
  fileSize: 3,
  fileSha256: FILE_SHA256,
  title: null,
  documentCode: null,
  documentId: null,
  documentVersion: null,
  status: 'RUNNING',
  stage: 'EMBED',
  searchable: false,
  reused: false,
  processedCount: 430,
  totalCount: 866,
  waitReason: null,
  nextRunAt: null,
  failureCode: null,
  failureMessage: null,
  retryable: false,
  createdAt: '2026-12-29T08:00:00Z',
  updatedAt: '2026-12-29T08:01:00Z',
  graph: null,
  ...overrides,
});

/** 图谱阶段的进度，缺省正在抽取 120/866。 */
export const ingestionGraph = (
  overrides: Partial<RagIngestionGraph> = {},
): RagIngestionGraph => ({
  status: 'RUNNING',
  sourceCount: 866,
  processedSourceCount: 120,
  nodeCount: 0,
  edgeCount: 0,
  skippedSourceCount: 0,
  skippedSources: [],
  ...overrides,
});
