import {
  ArrowDownToLine,
  Check,
  ChevronDown,
  CircleDollarSign,
  Clock3,
  FileText,
  FolderOpen,
  Inbox,
  LockKeyhole,
  Search,
  Settings,
  UserRound,
  X,
} from "lucide-react";

export const bountyLockIcons = {
  attachment: FileText,
  approved: Check,
  chevron: ChevronDown,
  coins: CircleDollarSign,
  download: ArrowDownToLine,
  inbox: Inbox,
  lock: LockKeyhole,
  pending: Clock3,
  project: FolderOpen,
  rejected: X,
  search: Search,
  settings: Settings,
  user: UserRound,
} as const;

export type BountyLockIconName = keyof typeof bountyLockIcons;
