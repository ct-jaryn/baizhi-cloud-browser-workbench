import { useSyncExternalStore } from 'react';
import { appFeatures, readAppEdition } from '../../../packages/contracts/edition';
import type { AppEdition, AppFeature } from '../../../packages/contracts/edition';

/**
 * 部署形态的前端开关。
 *
 * 服务端 `/api/status` 返回 `edition` 和已计算好的 `features`；壳层拿到后写入这里，
 * 各面板用 `useFeature()` 决定是否渲染。服务端同时会对关闭的能力返回 404，
 * 前端隐藏只是体验层，不能当作权限。
 *
 * 初始值按内部自用形态：即使状态还没读到，也不会先闪出商业化面板。
 */
let edition: AppEdition = 'internal';
let current = appFeatures('internal');
const listeners = new Set<() => void>();

export function setAppStatus(editionValue: string | undefined, features: Partial<Record<AppFeature, boolean>> | undefined) {
  const nextEdition = readAppEdition(editionValue);
  const defaults = appFeatures(nextEdition);
  const next = {
    billing: features?.billing ?? defaults.billing,
    onboarding: features?.onboarding ?? defaults.onboarding,
    migration: features?.migration ?? defaults.migration,
  };
  if (nextEdition === edition && next.billing === current.billing &&
      next.onboarding === current.onboarding && next.migration === current.migration) return;
  edition = nextEdition;
  current = next;
  for (const listener of listeners) listener();
}

export function currentEdition() {
  return edition;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useFeature(feature: AppFeature) {
  return useSyncExternalStore(subscribe, () => current[feature]);
}

export function useEdition() {
  return useSyncExternalStore(subscribe, () => edition);
}
