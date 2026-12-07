import type { AssetItem } from '../../../packages/domain/assets/index.js';
import { ApiError } from './api';

export const assetLibrariesPath = '/api/assets/libraries';
export const assetLibraryPath = (id: string) => `${assetLibrariesPath}/${encodeURIComponent(id)}`;
export const assetItemPath = (id: string) => `/api/assets/items/${encodeURIComponent(id)}`;
export const assetContent = (id: string) => assetItemPath(id) + '/content';
export const newAssetUploadKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), item => item.toString(16).padStart(2, '0')).join('');

export async function uploadWorkspaceImage(libraryId: string, file: File, requestId: string): Promise<AssetItem> {
  const query = new URLSearchParams({ filename: file.name, requestId });
  const response = await fetch(assetLibraryPath(libraryId) + '/items?' + query, {
    method: 'POST', credentials: 'same-origin', body: file, headers: { 'content-type': file.type || 'application/octet-stream' },
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(result?.error?.message || `上传未完成（${response.status}）`, response.status, result?.error?.code || 'upload_failed');
  const item = result?.item;
  if (!item || typeof item.id !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(item.id) ||
      item.libraryId !== libraryId || typeof item.filename !== 'string' || typeof item.mime !== 'string' || !Number.isSafeInteger(item.size) ||
      item.size <= 0) throw new ApiError('未能读取已上传的素材。请用原请求重试。', response.status, 'upload_unconfirmed');
  return item as AssetItem;
}
