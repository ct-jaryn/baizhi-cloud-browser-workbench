import type { Task } from './index.ts';

export const TASK_LIST_STATUSES = ['all', 'active', 'finished'] as const;
export const TASK_LIST_MAX_QUERY_LENGTH = 180;
export const TASK_LIST_DEFAULT_LIMIT = 30;
export const TASK_LIST_MAX_LIMIT = 100;
export const TASK_LIST_CURSOR_PATTERN = /^v1\.[A-Za-z0-9_-]{1,150}$/;

export type TaskListStatus = typeof TASK_LIST_STATUSES[number];
export type TaskListOptions = { query?: string; status?: TaskListStatus; limit?: number; before?: string };
export type TaskListPage = { tasks: Task[]; nextCursor?: string };
