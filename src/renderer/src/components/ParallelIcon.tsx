interface ParallelIconProps {
  size?: number;
  className?: string;
}

/**
 * 并行执行图标：三条并行竖线。
 * 用于图形节点、计划块徽标和树视图，与串行节点区分。
 */
export function ParallelIcon({ size = 12, className }: ParallelIconProps) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M4 3v10M8 3v10M12 3v10"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}
