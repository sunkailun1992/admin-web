import { ApiError } from '@admin-web/api';
import i18next from 'i18next';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as model from '../../src/lib/ingestionModel.ts';
import type { RagIngestionTaskVO } from '../../src/services/types.ts';
import {
  FILE_SHA256,
  ingestionGraph as graph,
  ingestionTask as task,
} from '../fixtures/ingestion.ts';

type Overrides = Partial<RagIngestionTaskVO>;

const t = i18next.getFixedT('zh-CN', 'rag');
/** 2026 年 12 月某日的本地时刻：显示的是本地时间，结果不随跑用例的机器在哪个时区变。 */
const at = (day: number, hour: number, minute: number) =>
  new Date(2026, 11, day, hour, minute);
const local = (day: number, hour: number, minute: number) =>
  at(day, hour, minute).toISOString();
/** 看页面的时刻，缺省 29 日 9 点。 */
const summary = (overrides: Overrides, now = at(29, 9, 0)) =>
  model.describeIngestion(task(overrides), t, 'zh-CN', now.getTime());
const missing = [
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
];
const FINISHED: Overrides = {
  status: 'SUCCEEDED',
  stage: 'GRAPH',
  searchable: true,
  processedCount: 866,
};
const GRAPHING: Overrides = { ...FINISHED, status: 'RUNNING' };

const texts: Array<[string, Overrides, model.IngestionSummary]> = [
  [
    'queued',
    { status: 'QUEUED', stage: 'PARSE', processedCount: 0, totalCount: 0 },
    { tone: 'progress', title: '已收到文件，正在排队' },
  ],
  [
    'queued again for the graph only',
    { ...GRAPHING, status: 'QUEUED' },
    { tone: 'progress', title: '文档已经能检索；图谱在排队' },
  ],
  [
    'parsing',
    { stage: 'PARSE', processedCount: 0, totalCount: 0 },
    { tone: 'progress', title: '正在解析文件' },
  ],
  [
    'writing before the total is known',
    { processedCount: 0, totalCount: 0 },
    { tone: 'progress', title: '正在写入' },
  ],
  ['writing', {}, { tone: 'progress', title: '正在写入，已完成 430/866 条' }],
  [
    'activating',
    { stage: 'ACTIVATE', processedCount: 866 },
    { tone: 'progress', title: '正在校验，通过后就能检索' },
  ],
  [
    'graph waiting for its turn',
    { ...GRAPHING, graph: graph({ status: 'QUEUED' }) },
    { tone: 'progress', title: '文档已经能检索；图谱在排队' },
  ],
  [
    'graph starting',
    GRAPHING,
    { tone: 'progress', title: '文档已经能检索；正在生成图谱' },
  ],
  [
    'graph running',
    { ...GRAPHING, graph: graph() },
    {
      tone: 'progress',
      title: '文档已经能检索；正在生成图谱，已完成 120/866 条',
    },
  ],
  [
    'rate limited',
    {
      status: 'WAITING',
      waitReason: 'RATE_LIMITED',
      nextRunAt: local(29, 16, 20),
    },
    {
      tone: 'info',
      title: '模型接口限流，16:20 自动继续',
      description: '到时间会自动接着做，不用管它。',
    },
  ],
  [
    'waiting for a service without a time',
    { status: 'WAITING', waitReason: 'UPSTREAM_UNAVAILABLE' },
    {
      tone: 'info',
      title: '用到的服务暂时连不上，稍后自动继续',
      description: '到时间会自动接着做，不用管它。',
    },
  ],
  [
    'waiting for the next graph attempt',
    {
      ...GRAPHING,
      status: 'WAITING',
      waitReason: 'GRAPH_RETRY',
      nextRunAt: local(29, 9, 5),
    },
    {
      tone: 'info',
      title: '图谱还没建成，09:05 自动继续',
      description: '文档已经能检索；到时间会自动接着做，不用管它。',
    },
  ],
  [
    'waiting for the graph service to be free',
    {
      ...GRAPHING,
      status: 'WAITING',
      waitReason: 'GRAPH_BUSY',
      nextRunAt: local(29, 9, 1),
    },
    {
      tone: 'info',
      title: '图谱服务正忙，09:01 自动继续',
      description: '文档已经能检索；到时间会自动接着做，不用管它。',
    },
  ],
  [
    // 这一轮还没查到新的，或者浏览器的钟走得快：不写已经过去的时刻。
    'waiting past the time it was told',
    {
      status: 'WAITING',
      waitReason: 'RATE_LIMITED',
      nextRunAt: local(29, 8, 59),
    },
    {
      tone: 'info',
      title: '模型接口限流，稍后自动继续',
      description: '到时间会自动接着做，不用管它。',
    },
  ],
  [
    'waiting for a reason this page does not know',
    { status: 'WAITING', nextRunAt: 'soon' },
    {
      tone: 'info',
      title: '暂时停下了，稍后自动继续',
      description: '到时间会自动接着做，不用管它。',
    },
  ],
  [
    'failed while parsing',
    { status: 'FAILED', stage: 'PARSE', failureMessage: '表里没有数据行' },
    {
      tone: 'error',
      title: '文件没能解析，还不能检索',
      description: '表里没有数据行',
    },
  ],
  [
    'failed while writing',
    { status: 'FAILED', failureMessage: '模型密钥无效' },
    {
      tone: 'error',
      title: '写入没有完成，还不能检索',
      description: '模型密钥无效',
    },
  ],
  [
    'failed validation without a reason',
    { status: 'FAILED', stage: 'ACTIVATE' },
    {
      tone: 'error',
      title: '校验没有通过，还不能检索',
      description: '服务没有给出原因。',
    },
  ],
  [
    'graph failed while the document stays searchable',
    { ...FINISHED, status: 'FAILED', failureMessage: '不合格的切片太多' },
    {
      tone: 'warning',
      title: '文档已经能检索；图谱没建成',
      description: '不合格的切片太多',
    },
  ],
  [
    'graph failed over too many sources without valid relations',
    {
      ...FINISHED,
      status: 'FAILED',
      failureMessage: '抽不出合格关系的行太多',
      graph: graph({
        status: 'FAILED',
        skippedSourceCount: 12,
        skippedSources: missing,
      }),
    },
    {
      tone: 'warning',
      title: '文档已经能检索；图谱没建成',
      description: '抽不出合格关系的行太多',
      detail: '抽不出关系的是：第12行 / 片段1、第34行 / 片段1，还有 10 条',
    },
  ],
  [
    'finished',
    { ...FINISHED, graph: graph({ status: 'SUCCEEDED' }) },
    { tone: 'success', title: '处理完成，文档能检索，图谱也建好了' },
  ],
  [
    'finished without a graph',
    FINISHED,
    { tone: 'success', title: '处理完成，现在就能检索' },
  ],
  [
    'finished with skipped sources',
    {
      ...FINISHED,
      graph: graph({
        status: 'SUCCEEDED',
        skippedSourceCount: 3,
        skippedSources: missing,
      }),
    },
    {
      tone: 'warning',
      title: '处理完成，文档能检索；图谱缺 3 条',
      description: '抽不出关系的是：第12行 / 片段1、第34行 / 片段1，还有 1 条',
    },
  ],
  [
    'the same file again',
    { ...FINISHED, reused: true, graph: graph({ status: 'SUCCEEDED' }) },
    { tone: 'success', title: '这份文件以前处理过，现在就能检索' },
  ],
  [
    'finished after the document was replaced',
    { ...FINISHED, graph: graph({ status: 'CANCELLED' }) },
    {
      tone: 'info',
      title: '处理完成，图谱不用建了',
      description: '处理期间这份文档被停用，或换成了新版本。',
    },
  ],
];

for (const [name, overrides, expected] of texts) {
  test(`the text says what is going on: ${name}`, () => {
    expect(summary(overrides)).toEqual(expected);
  });
}

test('a wait that ends on another day also shows the date, and the time follows the language', () => {
  const waiting: Overrides = {
    status: 'WAITING',
    waitReason: 'RATE_LIMITED',
    nextRunAt: local(30, 0, 5),
  };
  expect(summary(waiting, at(29, 23, 59)).title).toMatch(
    /^模型接口限流，12\/30\s00:05 自动继续$/,
  );
  const english = i18next.getFixedT('en-US', 'rag');
  expect(
    model.describeIngestion(
      task(waiting),
      english,
      'en-US',
      at(30, 0, 1).getTime(),
    ).title,
  ).toBe('The model API is rate limited; continues at 00:05');
});

test('steps before the current one are done, later ones have not started, and only countable steps carry numbers', () => {
  expect(model.ingestionSteps(task())).toEqual([
    { stage: 'PARSE', state: 'done' },
    {
      stage: 'EMBED',
      state: 'current',
      progress: { processed: 430, total: 866 },
    },
    { stage: 'ACTIVATE', state: 'todo' },
    { stage: 'GRAPH', state: 'todo' },
  ]);
  expect(
    model.ingestionSteps(task({ ...GRAPHING, graph: graph() })).at(-1),
  ).toEqual({
    stage: 'GRAPH',
    state: 'current',
    progress: { processed: 120, total: 866 },
  });
  const states = (overrides: Overrides) =>
    model.ingestionSteps(task(overrides)).map((step) => step.state);
  expect(states({ status: 'QUEUED', stage: 'PARSE' })).toStrictEqual([
    'waiting',
    'todo',
    'todo',
    'todo',
  ]);
  expect(states({ status: 'WAITING' })).toStrictEqual([
    'done',
    'waiting',
    'todo',
    'todo',
  ]);
  expect(states({ ...FINISHED, status: 'FAILED' })).toStrictEqual([
    'done',
    'done',
    'done',
    'failed',
  ]);
  expect(states(FINISHED)).toStrictEqual(['done', 'done', 'done', 'done']);
});

test('reading a task keeps only the agreed fields and never shows more done than the total', () => {
  const value = {
    ...task({
      processedCount: 900,
      graph: graph({ processedSourceCount: 900, skippedSources: missing }),
    }),
    secret: 'hidden',
  };
  expect(model.readRagIngestion(value)).toStrictEqual(
    task({
      processedCount: 866,
      graph: graph({ processedSourceCount: 866, skippedSources: missing }),
    }),
  );
  // 不认识的等待原因、图谱状态不影响其余部分。
  expect(
    model.readRagIngestion({
      ...task({ status: 'WAITING' }),
      waitReason: 'NEW_REASON',
      graph: { status: 'NEW_STATUS' },
    }),
  ).toStrictEqual(task({ status: 'WAITING' }));
});

test('an item that is not a task is skipped, and an answer that is not a list is a failure', () => {
  for (const value of [
    undefined,
    null,
    'text',
    [task()],
    { ...task(), id: ' ' },
    { ...task(), knowledgeBase: null },
    { ...task(), sourceName: undefined },
    { ...task(), status: 'DONE' },
    { ...task(), stage: 'OCR' },
  ])
    expect(model.readRagIngestion(value)).toBe(undefined);
  expect(
    model.readRagIngestions([{ ...task(), status: 'DONE' }, task()]),
  ).toStrictEqual([task()]);
  expect(() => model.readRagIngestions({ items: [] })).toThrow();
  expect(() => model.readRagIngestions(null)).toThrow();
});

test('the interval is 2 seconds while anything parses, writes or activates, 5 when only graphs or waits are left, and none at the end', () => {
  const delay = model.ingestionPollDelay;
  const waiting = task({ id: 'ing-2', status: 'WAITING' });
  for (const stage of ['PARSE', 'EMBED', 'ACTIVATE'] as const) {
    expect(delay([waiting, task({ stage })])).toBe(2000);
    expect(delay([task({ stage, status: 'QUEUED' })])).toBe(2000);
  }
  expect(delay([waiting])).toBe(5000);
  expect(delay([waiting, task(GRAPHING)])).toBe(5000);
  expect(delay([])).toBe(undefined);
  expect(delay([task(FINISHED), task({ id: 'ing-2', status: 'FAILED' })])).toBe(
    undefined,
  );
});

test('a task that left the list is read once by its id: finished ones stay, discarded ones go', async () => {
  const reads: string[] = [];
  const next = await model.refreshIngestions({
    previous: [
      task({ id: 'listed' }),
      task({ id: 'finished' }),
      task({ id: 'discarded' }),
      task({ ...FINISHED, id: 'finished-before' }),
    ],
    list: async () => [task({ id: 'listed', processedCount: 440 })],
    read: async (id) => {
      reads.push(id);
      if (id === 'discarded') throw new ApiError('任务不存在', { status: 404 });
      return task({ ...FINISHED, id });
    },
  });
  // 早就处理完的不会再变，不用再问。
  expect(reads).toStrictEqual(['finished', 'discarded']);
  expect(next).toStrictEqual([
    task({ id: 'listed', processedCount: 440 }),
    task({ ...FINISHED, id: 'finished' }),
    task({ ...FINISHED, id: 'finished-before' }),
  ]);
  // 按编号没读到，说不准是完成还是放弃：整轮算没读到，由轮询保留上一次结果。
  await expect(
    model.refreshIngestions({
      previous: [task()],
      list: async () => [],
      read: async () => {
        throw new ApiError('服务暂时不可用', { status: 503 });
      },
    }),
  ).rejects.toThrow('服务暂时不可用');
});

test('a task is replaced in place by its id, and the newest comes first', () => {
  const older = task({
    id: 'older',
    fileSha256: 'a'.repeat(64),
    createdAt: '2026-12-29T07:00:00Z',
  });
  const newer = task({ id: 'newer', createdAt: '2026-12-29T09:00:00Z' });
  expect(model.putIngestion([older], newer)).toStrictEqual([newer, older]);
  const updated = { ...older, processedCount: 500 };
  expect(model.putIngestion([newer, older], updated)).toStrictEqual([
    newer,
    updated,
  ]);
});

test('uploading the same file again takes the place of its earlier task, in the same knowledge base only', () => {
  const before = task({ ...FINISHED, id: 'before' });
  const elsewhere = task({
    ...FINISHED,
    id: 'elsewhere',
    knowledgeBase: 'hr-docs',
  });
  const again = task({ id: 'again', createdAt: '2026-12-29T10:00:00Z' });
  expect(model.putIngestion([before, elsewhere], again)).toStrictEqual([
    again,
    elsewhere,
  ]);
  // 没有摘要就认不出是不是同一份，只按编号换。
  const unnamed = task({ id: 'unnamed', fileSha256: '' });
  const other = task({
    id: 'other',
    fileSha256: '',
    createdAt: '2026-12-29T10:00:00Z',
  });
  expect(model.putIngestion([unnamed], other)).toStrictEqual([other, unnamed]);
});

test('the document list is read again when a task becomes searchable, ends or is discarded, not on plain progress', () => {
  const changed = model.ingestionDocumentsChanged;
  const before = [task()];
  expect(changed(before, [task({ processedCount: 440 })])).toBe(false);
  expect(changed([], before)).toBe(false);
  expect(changed(before, [task(GRAPHING)])).toBe(true);
  expect(changed(before, [task({ status: 'FAILED' })])).toBe(true);
  expect(changed(before, [])).toBe(true);
  const graphing = [task(GRAPHING)];
  expect(changed(graphing, [task({ ...GRAPHING, graph: graph() })])).toBe(
    false,
  );
  expect(changed(graphing, [task(FINISHED)])).toBe(true);
  expect(changed([task({ status: 'FAILED' })], [])).toBe(false);
});

// 假时钟：每次查询的时刻精确到毫秒，不等真实时间。
describe('polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** 依次回 answers（错误就抛出），记下每次查询距开始多少毫秒。 */
  function start(answers: Array<RagIngestionTaskVO[] | Error>) {
    const controller = new AbortController();
    const began = Date.now();
    const reads: number[] = [];
    const updates: Array<{
      tasks: readonly RagIngestionTaskVO[];
      previous: readonly RagIngestionTaskVO[];
    }> = [];
    const onFailure = vi.fn();
    const done = model.pollRagIngestions({
      signal: controller.signal,
      known: [],
      read: async () => {
        reads.push(Date.now() - began);
        const answer = answers.shift() ?? new Error('多查了一次');
        if (answer instanceof Error) throw answer;
        return answer;
      },
      onUpdate: (tasks, previous) => updates.push({ tasks, previous }),
      onFailure,
    });
    return { controller, done, reads, updates, onFailure };
  }

  test('follows the task at its own pace and stops when nothing is running', async () => {
    const run = start([
      [task()],
      [task(GRAPHING)],
      [task({ ...GRAPHING, status: 'WAITING' })],
      [task(FINISHED)],
    ]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(run.reads).toStrictEqual([0]);
    await vi.advanceTimersByTimeAsync(60_000);
    await run.done;
    expect(run.reads).toStrictEqual([0, 2000, 7000, 12_000]);
    expect(run.updates).toHaveLength(4);
    expect(run.onFailure).not.toHaveBeenCalled();
  });

  test('keeps the last result over failed reads and goes on asking', async () => {
    const run = start([
      [task()],
      new ApiError('服务暂时不可用', { status: 503 }),
      new ApiError('没有权限', { status: 403 }),
      [task({ status: 'FAILED' })],
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    await run.done;
    expect(run.reads).toStrictEqual([0, 2000, 4000, 6000]);
    expect(run.onFailure).toHaveBeenCalledTimes(2);
    // 两次没读到都没有交出新结果；读到之后是拿失败前的那一次来比。
    expect(run.updates).toStrictEqual([
      { tasks: [task()], previous: [] },
      { tasks: [task({ status: 'FAILED' })], previous: [task()] },
    ]);
  });

  test('retries a first read that may recover and gives up on one that will not', async () => {
    const flaky = start([new ApiError('Network Error'), []]);
    await vi.advanceTimersByTimeAsync(60_000);
    await flaky.done;
    expect(flaky.reads).toStrictEqual([0, 5000]);
    const denied = start([new ApiError('没有权限', { status: 403 })]);
    await vi.advanceTimersByTimeAsync(60_000);
    await denied.done;
    expect(denied.reads).toStrictEqual([0]);
    expect(denied.onFailure).toHaveBeenCalledTimes(1);
  });

  test('cancelling stops the wait at once and drops an answer that comes late', async () => {
    const waiting = start([[task()]]);
    await vi.advanceTimersByTimeAsync(1000);
    waiting.controller.abort();
    await waiting.done;
    expect(vi.getTimerCount()).toBe(0);
    expect(waiting.reads).toStrictEqual([0]);

    const controller = new AbortController();
    let answer: (tasks: RagIngestionTaskVO[]) => void = () => {};
    const onUpdate = vi.fn();
    const onFailure = vi.fn();
    const done = model.pollRagIngestions({
      signal: controller.signal,
      known: [],
      read: () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
      onUpdate,
      onFailure,
    });
    controller.abort();
    answer([task()]);
    await done;
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });
});

test('an explicit answer is the reason to show; a lost upload has to be looked up first', () => {
  const rejection = (error: unknown, checked?: boolean) =>
    model.uploadRejection(error, t, checked);
  for (const [status, message] of [
    [400, '文件不是有效的 XLSX'],
    [413, '文件超过 20 MB'],
    // 200 里的业务失败也是明确的回答。
    [200, '知识库编码不合法'],
  ] as const)
    expect(rejection(new ApiError(message, { status, code: 'A0400' }))).toBe(
      message,
    );
  // 没有业务码的不是后端说的：403 有本地化的说法，其余只有请求层拼出来的英文，换成看得懂的。
  expect(rejection(new ApiError('无权限访问', { status: 403 }))).toBe(
    '无权限访问',
  );
  expect(
    rejection(
      new ApiError('Request failed with status code 413', { status: 413 }),
    ),
  ).toBe('服务器拒绝了这次上传（HTTP 413）');
  for (const error of [
    new ApiError('Network Error'),
    new ApiError('timeout of 300000ms exceeded'),
    // 服务端出错时任务可能已经存下了，带着说明也要先查。
    new ApiError('系统繁忙', { status: 500, code: 'B0001' }),
    new ApiError('知识服务暂不可用', { status: 503, code: 'C0110' }),
    new ApiError('Request failed with status code 408', { status: 408 }),
    new ApiError('Request failed with status code 502', { status: 502 }),
    new ApiError('Request failed with status code 504', { status: 504 }),
    new Error('Invalid ingestion task'),
  ])
    expect(rejection(error)).toBe(undefined);
  // 已经查过、确实没有这份文件：带业务码的说法就是原因，只有状态码的仍按没传到说。
  expect(
    rejection(new ApiError('系统繁忙', { status: 500, code: 'B0001' }), true),
  ).toBe('系统繁忙');
  expect(
    rejection(
      new ApiError('知识服务暂不可用', { status: 503, code: 'C0110' }),
      true,
    ),
  ).toBe('知识服务暂不可用');
  expect(
    rejection(
      new ApiError('Request failed with status code 502', { status: 502 }),
      true,
    ),
  ).toBe(undefined);
  expect(rejection(new ApiError('Network Error'), true)).toBe(undefined);
});

const attempt: model.UploadAttempt = {
  file: new File(['abc'], '人员表.xlsx'),
  knowledgeBase: 'general-knowledge',
  startedAt: Date.parse('2026-12-29T08:00:00Z'),
};
const digest = async () => FILE_SHA256;

test('a lost upload is looked up by the digest of the file', async () => {
  const asked: unknown[] = [];
  const answering =
    (tasks: RagIngestionTaskVO[]) => async (params: unknown) => {
      asked.push(params);
      return tasks;
    };
  expect(
    await model.findUploadedTask(attempt, answering([task()]), digest),
  ).toStrictEqual(task());
  expect(asked).toStrictEqual([
    { knowledgeBase: 'general-knowledge', fileSha256: FILE_SHA256 },
  ]);
  expect(await model.findUploadedTask(attempt, answering([]), digest)).toBe(
    'missing',
  );
  // 回了别的文件也当没有，不拿别人的进度来显示。
  const other = task({ fileSha256: 'f'.repeat(64) });
  expect(
    await model.findUploadedTask(attempt, answering([other]), digest),
  ).toBe('missing');
  // 查询本身失败由调用方处理（说不准，可以再查一次）。
  await expect(
    model.findUploadedTask(
      attempt,
      async () => {
        throw new ApiError('服务暂时不可用', { status: 503 });
      },
      digest,
    ),
  ).rejects.toThrow('服务暂时不可用');
});

test('a copy that ended well before this upload does not count as this upload, whether it was done or had failed', async () => {
  const find = (overrides: Overrides) =>
    model.findUploadedTask(attempt, async () => [task(overrides)], digest);
  const ended: Overrides[] = [FINISHED, { status: 'FAILED' }];
  for (const overrides of ended) {
    expect(
      await find({ ...overrides, updatedAt: '2026-12-29T07:00:00Z' }),
    ).toBe('missing');
    // 浏览器与服务端的时钟差几分钟是常事，这种仍算这一次的。
    const recent = { ...overrides, updatedAt: '2026-12-29T07:58:00Z' };
    expect(await find(recent)).toStrictEqual(task(recent));
  }
  // 还没结束的，多久没动都是这份文件正在处理。
  const waiting: Overrides = {
    status: 'WAITING',
    updatedAt: '2026-12-29T07:00:00Z',
  };
  expect(await find(waiting)).toStrictEqual(task(waiting));
});

test('without a digest the unfinished tasks are matched by name and size, and a miss stays uncertain', async () => {
  const noDigest = async () => undefined;
  const asked: unknown[] = [];
  const found = await model.findUploadedTask(
    attempt,
    async (params) => {
      asked.push(params);
      return [task({ id: 'other', fileSize: 4 }), task()];
    },
    noDigest,
  );
  expect(found).toStrictEqual(task());
  expect(asked).toEqual([{ knowledgeBase: 'general-knowledge' }]);
  expect(await model.findUploadedTask(attempt, async () => [], noDigest)).toBe(
    'unknown',
  );
});

test('a file the browser can no longer read was not uploaded, so nothing is asked', async () => {
  const list = vi.fn(async () => []);
  expect(
    await model.findUploadedTask(attempt, list, async () => {
      throw new DOMException('changed', 'NotReadableError');
    }),
  ).toBe('missing');
  expect(list).not.toHaveBeenCalled();
});

test('the digest is the lower-case hex SHA-256, and a page without subtle crypto has none', async () => {
  const abc = {
    arrayBuffer: async () => new Uint8Array([97, 98, 99]).buffer,
  };
  const subtle = webcrypto.subtle as unknown as SubtleCrypto;
  expect(await model.fileSha256(abc, { subtle })).toBe(FILE_SHA256);
  expect(await model.fileSha256(abc, {})).toBe(undefined);
});
