import { createHash, randomUUID } from 'node:crypto';

/** 生成全局唯一 ID 的函数。生产环境用随机 UUID，实验和测试用带种子的确定序列。 */
export type IdSource = () => string;

let current: IdSource = randomUUID;

export function newId(): string {
  return current();
}

/**
 * 替换当前进程的 ID 生成器，返回恢复函数。
 * 模型能看到目标 ID 等值，只有 ID 确定，录制的模型响应才能按请求内容稳定命中。
 */
export function useIdSource(source: IdSource): () => void {
  const previous = current;
  current = source;
  return () => {
    current = previous;
  };
}

/** 由种子派生的确定 UUID 序列（格式与 v4 一致），同一种子总是产生同一序列。 */
export function seededIdSource(seed: string): IdSource {
  let counter = 0;
  return () => {
    const hex = createHash('sha256').update(`${seed}:${counter}`).digest('hex');
    counter += 1;
    const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  };
}
