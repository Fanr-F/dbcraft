import { Workflow } from 'lucide-react';

interface PlanIconProps {
  size?: number;
  className?: string;
}

/** 执行计划图标（Lucide Workflow）：两个相连的节点表示执行流程。 */
export function PlanIcon({ size = 16, className }: PlanIconProps) {
  return (
    <Workflow
      className={className}
      width={size}
      height={size}
      strokeWidth={1.7}
      aria-hidden="true"
      focusable="false"
    />
  );
}
