// 知识库（rag 服务）的接口类型，照 1.2.4 的 src/services/rag/types.d.ts（RagAPI 命名空间）。

export type SourceType =
  'xlsx' | 'docx' | 'pdf' | 'png' | 'jpg' | 'jpeg' | 'txt' | (string & {});

export type OcrCapabilities = {
  textRecognition?: boolean;
  tableStructure?: boolean;
  layoutAnalysis?: boolean;
};

export type SourceMetadata = {
  page?: number;
  block_type?: string;
  bbox?: [number, number, number, number] | null;
  ocr_capabilities?: OcrCapabilities;
};

export type DocumentValidationVO = {
  valid: boolean;
  expectedChunkCount: number;
  storedPointCount: number;
  validPointCount: number;
  invalidContentHashCount: number;
  invalidDimensionCount: number;
};

export type DocumentStatus =
  'STAGING' | 'ACTIVE' | 'SUPERSEDED' | 'FAILED' | 'DELETED' | (string & {});

export type DocumentVO = {
  documentId: string;
  knowledgeBase: string;
  documentCode: string;
  title: string;
  sourceName: string;
  sourceType: SourceType;
  documentVersion: number;
  status: DocumentStatus;
  chunkCount: number;
  duplicateChunkCount: number;
  fileFingerprint: string;
  ingestedAt: string;
};

export type RagIngestionStatus =
  'QUEUED' | 'RUNNING' | 'WAITING' | 'SUCCEEDED' | 'FAILED';

/** 处理的四步：解析、写入向量、校验并启用、生成图谱；成功后停在最后一步。 */
export type RagIngestionStage = 'PARSE' | 'EMBED' | 'ACTIVATE' | 'GRAPH';

export type RagIngestionWaitReason =
  'RATE_LIMITED' | 'UPSTREAM_UNAVAILABLE' | 'GRAPH_RETRY' | 'GRAPH_BUSY';

/** 图谱里没能抽出合格关系、被跳过的切片。 */
export type GraphSkippedSource = {
  sourceName: string | null;
  sourceLocator: string | null;
  reason: string;
};

export type RagIngestionGraph = {
  status: GraphBuildStatus;
  /** 要抽取的切片数。 */
  sourceCount: number;
  /** 已处理完的，含跳过的。 */
  processedSourceCount: number;
  nodeCount: number;
  edgeCount: number;
  skippedSourceCount: number;
  /** 最多 20 条，总数看 skippedSourceCount。 */
  skippedSources: GraphSkippedSource[];
};

/** 一份上传文件的后台处理任务；时刻都是 ISO-8601。 */
export type RagIngestionTaskVO = {
  id: string;
  knowledgeBase: string;
  sourceName: string;
  fileSize: number;
  /** 64 位小写十六进制。 */
  fileSha256: string;
  title: string | null;
  documentCode: string | null;
  /** 解析后才有，版本同。 */
  documentId: string | null;
  documentVersion: number | null;
  status: RagIngestionStatus;
  stage: RagIngestionStage;
  /** 文档已启用，现在就能检索。 */
  searchable: boolean;
  /** 同一份文件早就启用了，没有重新写入。 */
  reused: boolean;
  /** 已写入的切片数；总数在解析完之前是 0。 */
  processedCount: number;
  totalCount: number;
  /** 只在 WAITING 时有；nextRunAt 是下一次尝试的时刻。 */
  waitReason: RagIngestionWaitReason | null;
  nextRunAt: string | null;
  /** 只在 FAILED 时有；failureMessage 可以直接给用户看。 */
  failureCode: string | null;
  failureMessage: string | null;
  /** FAILED 且还能重试。 */
  retryable: boolean;
  createdAt: string;
  updatedAt: string;
  /** 图谱阶段开始之前是 null。 */
  graph: RagIngestionGraph | null;
};

export type DocumentChunkVO = {
  chunkId: string;
  chunkIndex: number;
  chunkType: string;
  sectionPath?: string;
  sourceName?: string;
  sourceLocator?: string;
  content: string;
  sourceMetadata?: SourceMetadata;
  duplicateLocators?: string[];
};

export type DocumentChunkPageVO = {
  documentId: string;
  items: DocumentChunkVO[];
  nextCursor?: string | null;
};

export type RetrievalRequest = {
  query: string;
  collectionName?: string;
  topK?: number;
  similarityThreshold?: number;
  maxContextCharacters?: number;
};

export type RetrievalChunkVO = {
  documentId: string;
  chunkId: string;
  title: string;
  source: string;
  content: string;
  score: number;
};

export type RetrievalVO = {
  enabled: boolean;
  matched: boolean;
  context: string;
  sourceCount: number;
  message: string;
  chunks: RetrievalChunkVO[];
};

export type GraphNodeType =
  'DOCUMENT' | 'SECTION' | 'RECORD' | 'CONCEPT' | 'ENTITY';

export type GraphRelationType =
  'CONTAINS' | 'HAS_ATTRIBUTE' | 'MENTIONS' | 'RELATED_TO';

export type GraphViewMode = 'OVERVIEW' | 'DETAIL';

export type KnowledgeGraphQuery = {
  knowledgeBase?: string;
  query?: string;
  nodeType?: GraphNodeType;
  viewMode?: GraphViewMode;
  limit?: number;
};

export type KnowledgeGraphSource = {
  pointId: string;
  documentId: string;
  documentCode: string;
  documentVersion: number;
  documentRevision: number;
  chunkId: string;
  contentSha256: string;
  sourceName?: string;
  sourceType?: SourceType;
  sourceLocator?: string;
  chunkType?: string;
  sectionPath?: string;
  sourceMetadata?: SourceMetadata;
  evidence?: string;
  evidenceTruncated?: boolean;
  evidenceNormalized?: boolean;
};

export type KnowledgeGraphNodeProperties = {
  sourceName?: string;
  sourceType?: SourceType;
  sourceMetadata?: SourceMetadata;
  chunkId?: string;
  chunkType?: string;
  sectionPath?: string;
  sources?: KnowledgeGraphSource[];
  sourceCount?: number;
  sourceTruncated?: boolean;
  [key: string]: unknown;
};

export type KnowledgeGraphNodeVO = {
  id: string;
  type: GraphNodeType;
  name: string;
  label?: string;
  documentId?: string;
  documentCode?: string;
  documentVersion?: number;
  sourceLocator?: string;
  properties?: KnowledgeGraphNodeProperties;
};

export type KnowledgeGraphEdgeVO = {
  id: string;
  source: string;
  target: string;
  type: GraphRelationType;
  label?: string;
  sourceLocator?: string;
  properties?: KnowledgeGraphNodeProperties;
};

export type GraphBuildStatus =
  'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';

export type GraphBuild = {
  buildId: string;
  knowledgeBase: string;
  status: GraphBuildStatus;
  documentCount: number;
  processedDocumentCount: number;
  nodeCount: number;
  edgeCount: number;
  errorCode?: string;
  createdAt?: string;
  updatedAt?: string;
  /** 以下四项旧引擎没有：要抽取的切片数、已处理完的（含跳过的）、跳过的总数与其中最多 20 条。 */
  sourceCount?: number;
  processedSourceCount?: number;
  skippedSourceCount?: number;
  skippedSources?: GraphSkippedSource[];
};

export type KnowledgeGraphVO = {
  knowledgeBase: string;
  viewMode: GraphViewMode;
  nodeCount: number;
  edgeCount: number;
  truncated: boolean;
  nodeTypeCounts: Record<string, number>;
  relationTypeCounts: Record<string, number>;
  nodes: KnowledgeGraphNodeVO[];
  edges: KnowledgeGraphEdgeVO[];
  backend?: 'neo4j';
  build?: GraphBuild | null;
};

export type KnowledgeGraphSyncVO = {
  knowledgeBase: string;
  documentCount: number;
  nodeCount: number;
  edgeCount: number;
  buildId?: string;
  status?: GraphBuildStatus;
};
