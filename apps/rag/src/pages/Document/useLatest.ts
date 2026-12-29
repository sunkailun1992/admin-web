import { useEffect, useRef } from 'react';

/** 渲染后同步到 ref 的最新值：异步回调里用它核对身份与知识库，不必重建回调。 */
export function useLatest<T>(value: T) {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  }, [value]);
  return ref;
}
