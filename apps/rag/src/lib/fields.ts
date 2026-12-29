// 读取接口数据的小工具：只认对象自己的字段，类型不对的当作没有（图谱与文档处理任务共用）。

export function own(value: unknown, key: string): unknown {
  return value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** 非空白的文字，超出 max 的部分截掉。 */
export function text(value: unknown, key: string, max = 512) {
  const field = own(value, key);
  return typeof field === 'string' && field.trim()
    ? field.slice(0, max)
    : undefined;
}

/** 非负整数。 */
export function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
