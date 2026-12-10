import { GitFork } from 'lucide-react';

interface ParallelIconProps {
  size?: number;
  className?: string;
}

/**
 * 并行执行图标（Lucide GitFork）：分叉图形表示并行分支。
 * 用于图形节点、计划块徽标和树视图，与串行节点区分。
 */
export function ParallelIcon({ size = 12, className }: ParallelIconProps) {
  return (
    <GitFork
      className={className}
      width={size}
      height={size}
      strokeWidth={2}
      aria-hidden="true"
      focusable="false"
    />
  );
}
