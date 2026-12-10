import {
  ArrowUpDown,
  ChevronRight,
  Copy,
  Database,
  Eye,
  FileCode2,
  Filter,
  Folder,
  History,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Square,
  Table2,
  X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

export type IconName =
  | 'plus'
  | 'play'
  | 'stop'
  | 'database'
  | 'table'
  | 'view'
  | 'script'
  | 'history'
  | 'settings'
  | 'close'
  | 'refresh'
  | 'search'
  | 'copy'
  | 'filter'
  | 'folder'
  | 'chevron'
  | 'transfer'
  | 'plug';

const ICONS: Record<IconName, LucideIcon> = {
  plus: Plus,
  play: Play,
  stop: Square,
  database: Database,
  table: Table2,
  view: Eye,
  script: FileCode2,
  history: History,
  settings: Settings,
  close: X,
  refresh: RefreshCw,
  search: Search,
  copy: Copy,
  filter: Filter,
  folder: Folder,
  chevron: ChevronRight,
  transfer: ArrowUpDown,
  plug: Plug,
};

interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
}

export function Icon({ name, size = 16, className }: IconProps) {
  const Component = ICONS[name];
  return (
    <Component
      className={className}
      width={size}
      height={size}
      strokeWidth={1.7}
      aria-hidden="true"
      focusable="false"
    />
  );
}
