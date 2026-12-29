import { setSelectedTenantId, useSession } from '@admin-web/auth';
import { setupMswWorker } from '@admin-web/test-utils/browser';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import type { InternalAxiosRequestConfig } from 'axios';
import { http, HttpResponse } from 'msw';
import { toast } from 'sonner';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { client } from '../../src/http.ts';
import DocumentPage from '../../src/pages/Document/index.tsx';
import type {
  DocumentVO,
  RagIngestionTaskVO,
} from '../../src/services/types.ts';
import {
  FILE_SHA256,
  ingestionGraph,
  ingestionTask,
} from '../fixtures/ingestion.ts';
import { ok, renderPage } from './support.tsx';

// 文件的后台处理：上传侧栏与文档列表上方的面板显示同一条任务。用例改假后端里的任务来推进度，
// 再让页面重新可见（页面会立刻查一次），不等真实的两秒；轮询节奏的边界在 unit/ingestionModel.test.ts。
const worker = setupMswWorker();

const DOCUMENTS = '/api/rag/documents';
const TASKS = '/api/rag/documents/ingestions';
const PANEL = '文件处理进度';
const WRITING = '正在写入，已完成 430/866 条';
const STALE = '暂时读不到最新进度，正在重试；下面是上一次读到的。';
const UNREADABLE = '暂时读不到处理进度，稍后刷新再看。';
const DISMISS = '放弃处理这份文件？';

/** 每一次查任务列表的请求：看次数、参数，以及有没有被取消。 */
let polls: InternalAxiosRequestConfig[] = [];
let interceptor: number;
beforeEach(() => {
  polls = [];
  interceptor = client.interceptors.request.use((config) => {
    if (config.url === TASKS) polls.push(config);
    return config;
  });
});
afterEach(() => {
  // 先卸载：还在查的随之取消，不会在清掉处理器之后再发请求。
  cleanup();
  client.interceptors.request.eject(interceptor);
  Reflect.deleteProperty(document, 'visibilityState');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const failure = (status: number, errorMessage: string): Response =>
  HttpResponse.json(
    { success: false, code: 'B0001', errorMessage },
    { status },
  );

const documentIn = (knowledgeBase: string): DocumentVO => ({
  documentId: `doc-${knowledgeBase}`,
  knowledgeBase,
  documentCode: 'manual',
  title: '合成手册',
  sourceName: 'manual.pdf',
  sourceType: 'pdf',
  documentVersion: 1,
  status: 'ACTIVE',
  chunkCount: 3,
  duplicateChunkCount: 0,
  fileFingerprint: 'f',
  ingestedAt: '2026-11-20T08:00:00Z',
});

/** 假后端，按接口约定回任务；用例直接改 tasks 来推进度，offline 时查任务都断网。 */
function serveIngestions(
  tasks: RagIngestionTaskVO[] = [],
  documents: DocumentVO[] = [],
) {
  const backend = {
    tasks,
    documentReads: 0,
    offline: false,
    dismissed: [] as string[],
  };
  worker.use(
    http.get(DOCUMENTS, () => {
      backend.documentReads += 1;
      return HttpResponse.json(ok(documents));
    }),
    http.get(TASKS, ({ request }): Response => {
      if (backend.offline) return HttpResponse.error();
      const query = new URL(request.url).searchParams;
      const knowledgeBase = query.get('knowledgeBase');
      const sha256 = query.get('fileSha256');
      const found = backend.tasks.filter(
        (task) =>
          (!knowledgeBase || task.knowledgeBase === knowledgeBase) &&
          (sha256
            ? task.fileSha256 === sha256
            : task.status !== 'SUCCEEDED' || !!task.graph?.skippedSourceCount),
      );
      return HttpResponse.json(ok(sha256 ? found.slice(0, 1) : found));
    }),
    http.get(`${TASKS}/:id`, ({ params }): Response => {
      if (backend.offline) return HttpResponse.error();
      const task = backend.tasks.find((item) => item.id === params.id);
      return task ? HttpResponse.json(ok(task)) : failure(404, '任务不存在');
    }),
    http.delete(`${TASKS}/:id`, ({ params }) => {
      backend.dismissed.push(String(params.id));
      backend.tasks = backend.tasks.filter((task) => task.id !== params.id);
      return HttpResponse.json(ok(true));
    }),
  );
  return backend;
}

/** 切到别的标签页，或切回来；切回来时页面立刻查一次。 */
function setVisibility(value: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

/** 只接管 setTimeout（轮询用它等）：跟着真实时间走，也能一下拨快很多。 */
const fakeClock = () =>
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout'],
    shouldAdvanceTime: true,
  });
const advance = (milliseconds: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });

const findPanel = () => screen.findByRole('region', { name: PANEL });

/** 打开上传侧栏，选好文件并提交，返回侧栏。 */
async function sendFile(user: UserEvent) {
  await user.click(await screen.findByRole('button', { name: '上传文档' }));
  const sheet = await screen.findByRole('dialog', { name: '上传知识文档' });
  await user.upload(
    within(sheet).getByLabelText('拖入文件或点击选择'),
    new File(['abc'], '人员表.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
  );
  await user.click(within(sheet).getByRole('button', { name: '上传' }));
  return sheet;
}

test('an accepted upload shows its steps, can be closed and is still there after a reload', async () => {
  const backend = serveIngestions();
  worker.use(
    http.post(DOCUMENTS, () => {
      backend.tasks = [ingestionTask()];
      return HttpResponse.json(ok(ingestionTask()), { status: 202 });
    }),
  );
  const user = userEvent.setup();
  const { unmount } = await renderPage(<DocumentPage />);
  const sheet = await sendFile(user);
  const card = await within(sheet).findByRole('group', { name: '人员表.xlsx' });
  expect(within(card).getByText(WRITING)).toBeVisible();
  expect(
    within(card).getByRole('progressbar', { name: '写入向量' }),
  ).toHaveAttribute('aria-valuenow', '50');
  expect(
    within(card)
      .getAllByRole('listitem')
      .map((step) => step.textContent),
  ).toStrictEqual([
    '解析文件已完成',
    '写入向量430/866进行中',
    '校验并启用还没开始',
    '生成图谱还没开始',
  ]);
  expect(
    within(sheet).getByText(
      '文件已经传到了，可以关掉这个窗口，处理会继续；进度在文档列表上方看。',
    ),
  ).toBeVisible();

  await user.click(within(sheet).getByRole('button', { name: '关闭' }));
  expect(within(await findPanel()).getByText(WRITING)).toBeVisible();
  expect(sheet).not.toBeInTheDocument();

  // 刷新页面：任务从服务端重新读，还在。
  unmount();
  await renderPage(<DocumentPage />);
  expect(within(await findPanel()).getByText(WRITING)).toBeVisible();
  // 还在写入，文档列表不用跟着重读：两次都是打开页面时读的。
  await waitFor(() => expect(backend.documentReads).toBe(2));
});

test('without a file in progress there is no panel, and the page does not keep asking', async () => {
  fakeClock();
  serveIngestions([], [documentIn('general-knowledge')]);
  await renderPage(<DocumentPage />);
  expect(await screen.findByText('已载入 1 份')).toBeVisible();
  await advance(60_000);
  expect(polls).toHaveLength(1);
  expect(screen.queryByRole('region', { name: PANEL })).toBeNull();
});

test('the sheet stays open while the file is on its way and can be closed once it has arrived', async () => {
  const backend = serveIngestions();
  let arrive: () => void = () => {};
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  worker.use(
    http.post(DOCUMENTS, async () => {
      await arrived;
      backend.tasks = [ingestionTask()];
      return HttpResponse.json(ok(ingestionTask()), { status: 202 });
    }),
  );
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  const sheet = await sendFile(user);
  expect(
    await within(sheet).findByText('正在上传文件，传完就能关掉这个窗口'),
  ).toBeVisible();
  const close = within(sheet).getByRole('button', { name: '关闭' });
  expect(close).toBeDisabled();
  expect(within(sheet).queryByRole('button', { name: 'Close' })).toBeNull();
  await user.keyboard('{Escape}');
  expect(sheet).toBeInTheDocument();

  arrive();
  expect(await within(sheet).findByText(WRITING)).toBeVisible();
  expect(close).toBeEnabled();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(sheet).not.toBeInTheDocument());
});

test('the panel follows a file to the end, refreshes the document list and keeps the result until it is put away', async () => {
  const backend = serveIngestions([ingestionTask()]);
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  const panel = await findPanel();
  expect(within(panel).getByText(WRITING)).toBeVisible();
  await waitFor(() => expect(backend.documentReads).toBe(1));

  const graphing = ingestionTask({
    stage: 'GRAPH',
    searchable: true,
    processedCount: 866,
    graph: ingestionGraph(),
  });
  backend.tasks = [graphing];
  setVisibility('visible');
  expect(
    await within(panel).findByText(
      '文档已经能检索；正在生成图谱，已完成 120/866 条',
    ),
  ).toBeVisible();
  // 能检索了，文档列表重读一次。
  await waitFor(() => expect(backend.documentReads).toBe(2));

  backend.tasks = [
    {
      ...graphing,
      status: 'SUCCEEDED',
      graph: ingestionGraph({
        status: 'SUCCEEDED',
        processedSourceCount: 866,
        skippedSourceCount: 3,
        skippedSources: [
          {
            sourceName: '人员表.xlsx',
            sourceLocator: '第12行 / 片段1',
            reason: 'ENTITY_NOT_IN_SOURCE',
          },
          {
            sourceName: '人员表.xlsx',
            sourceLocator: '第34行 / 片段1',
            reason: 'JSON_SYNTAX',
          },
        ],
      }),
    },
  ];
  setVisibility('visible');
  expect(
    await within(panel).findByRole('alert', {
      name: '处理完成，文档能检索；图谱缺 3 条',
    }),
  ).toHaveTextContent(
    '抽不出关系的是：第12行 / 片段1、第34行 / 片段1，还有 1 条',
  );
  await waitFor(() => expect(backend.documentReads).toBe(3));

  await user.click(within(panel).getByRole('button', { name: '收起' }));
  expect(panel).not.toBeInTheDocument();
  // 等服务端收到再结束，不让这个请求落到下一条用例里。
  await waitFor(() => expect(backend.dismissed).toStrictEqual(['ing-1']));
});

/** 处理完、但图谱缺行的一条：服务端一直列着它，直到收起。 */
const finishedWithGaps = () =>
  ingestionTask({
    status: 'SUCCEEDED',
    stage: 'GRAPH',
    searchable: true,
    processedCount: 866,
    graph: ingestionGraph({ status: 'SUCCEEDED', skippedSourceCount: 3 }),
  });

test('a finished file whose graph misses rows is listed until it is put away, a plain one needs no word to the server', async () => {
  const running = ingestionTask({
    id: 'ing-2',
    sourceName: '说明书.pdf',
    stage: 'GRAPH',
    searchable: true,
    graph: ingestionGraph(),
  });
  const backend = serveIngestions([finishedWithGaps(), running]);
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  const panel = await findPanel();
  const card = (name: string) => within(panel).getByRole('group', { name });
  expect(
    within(card('人员表.xlsx')).getByText('处理完成，文档能检索；图谱缺 3 条'),
  ).toBeVisible();

  backend.tasks = [
    finishedWithGaps(),
    {
      ...running,
      status: 'SUCCEEDED',
      graph: ingestionGraph({ status: 'SUCCEEDED' }),
    },
  ];
  setVisibility('visible');
  const plain = card('说明书.pdf');
  await user.click(await within(plain).findByRole('button', { name: '收起' }));
  expect(plain).not.toBeInTheDocument();

  await user.click(
    within(card('人员表.xlsx')).getByRole('button', { name: '收起' }),
  );
  expect(panel).not.toBeInTheDocument();
  await waitFor(() => expect(backend.dismissed).toStrictEqual(['ing-1']));
  // 收起之后再查一轮，服务端也不再列它。
  await waitFor(() => expect(polls.length).toBeGreaterThan(3));
  expect(screen.queryByRole('region', { name: PANEL })).toBeNull();
});

test('a file that could not be put away comes back with the reason', async () => {
  serveIngestions([finishedWithGaps()]);
  worker.use(http.delete(`${TASKS}/:id`, () => failure(500, '暂时收不起来')));
  const notice = vi.spyOn(toast, 'error');
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  const panel = await findPanel();
  await user.click(within(panel).getByRole('button', { name: '收起' }));
  await waitFor(() =>
    expect(notice.mock.calls).toStrictEqual([['暂时收不起来']]),
  );
  expect(
    within(await findPanel()).getByText('处理完成，文档能检索；图谱缺 3 条'),
  ).toBeVisible();
});

test('each unfinished file says how far it is, what it waits for or why it failed, and offers only what can be done', async () => {
  serveIngestions([
    ingestionTask(),
    ingestionTask({
      id: 'ing-2',
      sourceName: '限流.xlsx',
      status: 'WAITING',
      waitReason: 'RATE_LIMITED',
      nextRunAt: new Date(2099, 0, 1, 16, 20).toISOString(),
    }),
    ingestionTask({
      id: 'ing-3',
      sourceName: '坏文件.xlsx',
      status: 'FAILED',
      stage: 'PARSE',
      failureMessage: '文件不是有效的 XLSX',
    }),
    ingestionTask({
      id: 'ing-4',
      sourceName: '说明书.pdf',
      status: 'FAILED',
      stage: 'GRAPH',
      searchable: true,
      failureMessage: '不合格的切片太多',
      retryable: true,
    }),
  ]);
  await renderPage(<DocumentPage />);
  const panel = await findPanel();
  const card = (name: string) =>
    within(within(panel).getByRole('group', { name }));
  const actions = (name: string) =>
    card(name)
      .getAllByRole('button')
      .map((button) => button.textContent);
  expect(card('人员表.xlsx').getByText(WRITING)).toBeVisible();
  expect(actions('人员表.xlsx')).toStrictEqual(['放弃']);
  expect(
    card('限流.xlsx').getByRole('status', {
      name: /^模型接口限流，1\/1\s16:20 自动继续$/,
    }),
  ).toBeVisible();
  expect(actions('限流.xlsx')).toStrictEqual(['放弃']);
  // 重试也没有用的，只能放弃。
  expect(
    card('坏文件.xlsx').getByRole('alert', {
      name: '文件没能解析，还不能检索',
    }),
  ).toHaveTextContent('文件不是有效的 XLSX');
  expect(actions('坏文件.xlsx')).toStrictEqual(['放弃']);
  expect(
    card('说明书.pdf').getByRole('alert', {
      name: '文档已经能检索；图谱没建成',
    }),
  ).toHaveTextContent('不合格的切片太多');
  expect(actions('说明书.pdf')).toStrictEqual(['重试', '放弃']);
});

test('a refused retry shows the reason and keeps the file, an accepted one puts it back to work', async () => {
  const backend = serveIngestions([
    ingestionTask({
      status: 'FAILED',
      failureMessage: '模型密钥无效',
      retryable: true,
    }),
  ]);
  const notice = vi.spyOn(toast, 'error');
  const retried: unknown[] = [];
  let refused = true;
  worker.use(
    http.post(`${TASKS}/:id/retries`, ({ params }): Response => {
      retried.push(params.id);
      if (refused) return failure(409, '这份文件正在处理，不用重试');
      backend.tasks = [ingestionTask({ status: 'QUEUED' })];
      return HttpResponse.json(ok(backend.tasks[0]));
    }),
  );
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  const panel = await findPanel();
  const retry = within(panel).getByRole('button', { name: '重试' });
  await user.click(retry);
  await waitFor(() =>
    expect(notice.mock.calls).toStrictEqual([['这份文件正在处理，不用重试']]),
  );
  await waitFor(() => expect(retry).toBeEnabled());
  expect(within(panel).getByText('模型密钥无效')).toBeVisible();

  refused = false;
  await user.click(retry);
  expect(await within(panel).findByText('已收到文件，正在排队')).toBeVisible();
  expect(within(panel).queryByRole('button', { name: '重试' })).toBeNull();
  expect(retried).toStrictEqual(['ing-1', 'ing-1']);
});

test('discarding a file needs a confirmation, which stays open when it fails', async () => {
  const backend = serveIngestions([
    ingestionTask({ status: 'FAILED', failureMessage: '模型密钥无效' }),
  ]);
  const notice = vi.spyOn(toast, 'error');
  const discarded: unknown[] = [];
  let refused = true;
  worker.use(
    http.delete(`${TASKS}/:id`, ({ params }): Response => {
      discarded.push(params.id);
      if (refused) return failure(500, '暂时放弃不了');
      backend.tasks = [];
      return HttpResponse.json(ok(true));
    }),
  );
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  const panel = await findPanel();
  await user.click(within(panel).getByRole('button', { name: '放弃' }));
  const asked = await screen.findByRole('alertdialog', { name: DISMISS });
  await user.click(within(asked).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(asked).not.toBeInTheDocument());
  expect(discarded).toHaveLength(0);

  await user.click(await within(panel).findByRole('button', { name: '放弃' }));
  const dialog = await screen.findByRole('alertdialog', { name: DISMISS });
  const confirm = within(dialog).getByRole('button', { name: '放弃' });
  await user.click(confirm);
  await waitFor(() =>
    expect(notice.mock.calls).toStrictEqual([['暂时放弃不了']]),
  );
  await waitFor(() => expect(confirm).toBeEnabled());
  expect(dialog).toBeVisible();

  refused = false;
  await user.click(confirm);
  await waitFor(() => expect(panel).not.toBeInTheDocument());
  expect(discarded).toStrictEqual(['ing-1', 'ing-1']);
});

test('an explicit rejection shows the reason the server gave, only in the sheet', async () => {
  serveIngestions();
  const notice = vi.spyOn(toast, 'error');
  worker.use(http.post(DOCUMENTS, () => failure(400, '表格里没有数据行')));
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  const sheet = await sendFile(user);
  expect(
    await within(sheet).findByRole('alert', { name: '没有上传成功' }),
  ).toHaveTextContent('表格里没有数据行');
  expect(notice).not.toHaveBeenCalled();
  // 原因已经明确，不用再去查有没有传到。
  expect(polls).toHaveLength(1);
  expect(within(sheet).getByRole('button', { name: '上传' })).toBeEnabled();
});

test('a rejection from something in front of the service is said in plain words', async () => {
  serveIngestions();
  worker.use(
    http.post(DOCUMENTS, () =>
      HttpResponse.html('<h1>413</h1>', { status: 413 }),
    ),
  );
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  const sheet = await sendFile(user);
  expect(
    await within(sheet).findByRole('alert', { name: '没有上传成功' }),
  ).toHaveTextContent('服务器拒绝了这次上传（HTTP 413）');
});

test('after a server error the file is looked up first: without a task the reason is shown, with one the progress', async () => {
  const backend = serveIngestions();
  let saved = false;
  worker.use(
    http.post(DOCUMENTS, () => {
      if (saved) backend.tasks = [ingestionTask()];
      return failure(500, '系统繁忙');
    }),
  );
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  const sheet = await sendFile(user);
  expect(
    await within(sheet).findByRole('alert', { name: '没有上传成功' }),
  ).toHaveTextContent('系统繁忙');

  saved = true;
  await user.click(within(sheet).getByRole('button', { name: '上传' }));
  expect(await within(sheet).findByText(WRITING)).toBeVisible();
});

test('when the answer gets lost, the file is looked up by its digest and the progress goes on', async () => {
  const backend = serveIngestions();
  const notice = vi.spyOn(toast, 'error');
  worker.use(
    http.post(DOCUMENTS, (): Response => {
      // 文件传到了，回应丢了。
      backend.tasks = [ingestionTask()];
      return HttpResponse.error();
    }),
  );
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  const sheet = await sendFile(user);
  expect(await within(sheet).findByText(WRITING)).toBeVisible();
  expect(polls[1]!.params).toMatchObject({
    knowledgeBase: 'general-knowledge',
    fileSha256: FILE_SHA256,
  });
  expect(notice).not.toHaveBeenCalled();

  // 接着传下一份：回到空表单。
  await user.click(within(sheet).getByRole('button', { name: '继续上传' }));
  expect(within(sheet).getByLabelText('拖入文件或点击选择')).toBeEnabled();
  expect(within(sheet).queryByText('人员表.xlsx')).toBeNull();
});

test('a file that never arrived can be sent again; when that cannot be told, it is checked again without sending it', async () => {
  const backend = serveIngestions();
  let uploads = 0;
  worker.use(
    http.post(DOCUMENTS, (): Response => {
      uploads += 1;
      return HttpResponse.error();
    }),
  );
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  const sheet = await sendFile(user);
  expect(
    await within(sheet).findByRole('alert', {
      name: '没有传成功，可以重新上传',
    }),
  ).toBeVisible();

  // 再传一次，这回连任务也查不到。
  backend.offline = true;
  await user.click(within(sheet).getByRole('button', { name: '上传' }));
  const unknown = await within(sheet).findByRole('alert', {
    name: '还不确定有没有传成功',
  });
  backend.offline = false;
  backend.tasks = [ingestionTask()];
  await user.click(within(unknown).getByRole('button', { name: '再查一次' }));
  expect(await within(sheet).findByText(WRITING)).toBeVisible();
  expect(uploads).toBe(2);
});

test('a failed progress read keeps the last result without a toast, and the next good one clears the hint', async () => {
  const backend = serveIngestions([ingestionTask()]);
  const notice = vi.spyOn(toast, 'error');
  await renderPage(<DocumentPage />);
  const panel = await findPanel();
  expect(within(panel).queryByText(STALE)).toBeNull();

  backend.offline = true;
  setVisibility('visible');
  expect(await within(panel).findByText(STALE)).toBeVisible();
  expect(within(panel).getByText(WRITING)).toBeVisible();
  expect(notice).not.toHaveBeenCalled();

  backend.offline = false;
  backend.tasks = [ingestionTask({ processedCount: 500 })];
  setVisibility('visible');
  expect(
    await within(panel).findByText('正在写入，已完成 500/866 条'),
  ).toBeVisible();
  expect(within(panel).queryByText(STALE)).toBeNull();
});

test('when nothing could be read yet the page says so, and refreshing the list reads the files again', async () => {
  const backend = serveIngestions([ingestionTask()]);
  // 没有权限这类失败不会自己再查，进度只能靠刷新读回来。
  worker.use(http.get(TASKS, () => failure(403, '没有权限'), { once: true }));
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  expect(await screen.findByRole('alert', { name: UNREADABLE })).toBeVisible();
  expect(screen.queryByRole('region', { name: PANEL })).toBeNull();

  await user.click(screen.getByRole('button', { name: '刷新' }));
  expect(within(await findPanel()).getByText(WRITING)).toBeVisible();
  expect(screen.queryByText(UNREADABLE)).toBeNull();
  await waitFor(() => expect(backend.documentReads).toBe(2));
});

test('the page asks again by itself, rests while it is hidden, asks at once when it is back and stops when it is left', async () => {
  fakeClock();
  const backend = serveIngestions([ingestionTask()]);
  const { unmount } = await renderPage(<DocumentPage />);
  const panel = await findPanel();
  backend.tasks = [ingestionTask({ processedCount: 500 })];
  await advance(2000);
  expect(
    await within(panel).findByText('正在写入，已完成 500/866 条'),
  ).toBeVisible();

  setVisibility('hidden');
  await advance(0);
  const asked = polls.length;
  backend.tasks = [ingestionTask({ processedCount: 600 })];
  await advance(60_000);
  expect(polls).toHaveLength(asked);
  expect(within(panel).getByText('正在写入，已完成 500/866 条')).toBeVisible();

  setVisibility('visible');
  await advance(0);
  expect(polls).toHaveLength(asked + 1);
  expect(
    await within(panel).findByText('正在写入，已完成 600/866 条'),
  ).toBeVisible();

  unmount();
  expect(polls.at(-1)!.signal!.aborted).toBe(true);
  await advance(0);
  const left = polls.length;
  await advance(60_000);
  expect(polls).toHaveLength(left);
});

/** 与主应用的租户切换一样：记下选中的租户，再重新读会话。 */
function TenantSwitch() {
  const { refresh } = useSession();
  return (
    <button
      type="button"
      onClick={() => {
        setSelectedTenantId('t2');
        void refresh();
      }}
    >
      切换租户
    </button>
  );
}

test('switching the tenant cancels the old read, and its late answer never reaches the page', async () => {
  let answerOldTenant: () => void = () => {};
  const oldTenant = new Promise<void>((resolve) => {
    answerOldTenant = resolve;
  });
  let processedCount = 430;
  serveIngestions();
  worker.use(
    http.get('/auth/current/resources', () =>
      HttpResponse.json(
        ok({
          userId: 'u0',
          username: 'operator',
          tenantId: 't2',
          adminType: 'TENANT_ADMIN',
          permissions: ['rag:document:manage'],
          frontendResources: [
            { id: 'r0', code: 'menu:rag:document', tenantId: 't2' },
          ],
          backendResources: [],
        }),
      ),
    ),
    http.get(TASKS, async ({ request }): Promise<Response> => {
      if (request.headers.get('x-tenant-id') === 't2')
        return HttpResponse.json(
          ok([
            ingestionTask({
              id: 'ing-2',
              sourceName: '新租户.xlsx',
              processedCount,
            }),
          ]),
        );
      await oldTenant;
      return HttpResponse.json(
        ok([ingestionTask({ sourceName: '旧租户.xlsx' })]),
      );
    }),
  );
  const user = userEvent.setup();
  await renderPage(
    <>
      <TenantSwitch />
      <DocumentPage />
    </>,
  );
  await waitFor(() => expect(polls).toHaveLength(1));
  await user.click(screen.getByRole('button', { name: '切换租户' }));
  const panel = await findPanel();
  expect(within(panel).getByText('新租户.xlsx')).toBeVisible();
  expect(polls[0]!.signal!.aborted).toBe(true);

  // 旧租户的结果这时才回来；再查一轮之后，页面上仍然只有新租户的。
  answerOldTenant();
  processedCount = 500;
  setVisibility('visible');
  expect(
    await within(panel).findByText('正在写入，已完成 500/866 条'),
  ).toBeVisible();
  expect(screen.queryByText('旧租户.xlsx')).toBeNull();
});

test('choosing a knowledge base cancels the old read and lists only its own files', async () => {
  serveIngestions(
    [
      ingestionTask(),
      ingestionTask({
        id: 'ing-2',
        knowledgeBase: 'hr-docs',
        sourceName: '请假制度.docx',
      }),
    ],
    [documentIn('general-knowledge'), documentIn('hr-docs')],
  );
  const user = userEvent.setup();
  await renderPage(<DocumentPage />);
  expect(await screen.findByText('已载入 2 份')).toBeVisible();
  expect(
    await screen.findByRole('group', { name: '人员表.xlsx' }),
  ).toBeVisible();
  expect(screen.getByRole('group', { name: '请假制度.docx' })).toBeVisible();
  const { signal } = polls.at(-1)!;

  await user.click(screen.getByRole('combobox', { name: '筛选知识库' }));
  await user.click(screen.getByRole('option', { name: 'hr-docs' }));
  // Radix Select 关闭后下一帧才撤掉页面其余部分的 aria-hidden，要等它可访问再查。
  expect(
    await screen.findByRole('group', { name: '请假制度.docx' }),
  ).toBeVisible();
  expect(screen.queryByRole('group', { name: '人员表.xlsx' })).toBeNull();
  expect(signal!.aborted).toBe(true);
  expect(polls.at(-1)!.params).toMatchObject({ knowledgeBase: 'hr-docs' });
});
