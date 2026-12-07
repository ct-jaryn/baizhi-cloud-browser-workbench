import { baijiahaoCoverRefs, dayuCoverRefs } from '../../../packages/contracts/publishing-settings';
import type { DayuCover } from '../../../packages/contracts/publishing-settings';

const assetIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const assetContent = (id: string) => `/api/assets/items/${encodeURIComponent(id)}/content`;

type PublicationAssetPlatform = 'baijiahao' | 'dayu' | 'bilibili' | 'medium';

const platformCopy = {
  dayu: {
    bodyTitle: '正文配图原图',
    bodyNote: '请按此顺序在大鱼号原编辑器插入正文配图。',
    bodyLabel: '大鱼号正文配图下载顺序',
    coverLabel: '大鱼号封面',
  },
  baijiahao: {
    bodyTitle: '百家号正文配图原图',
    bodyNote: '请按此顺序在原图文编辑页插入正文配图。',
    bodyLabel: '百家号正文配图下载顺序',
    coverLabel: '百家号封面',
  },
  bilibili: {
    bodyTitle: '专栏正文配图',
    bodyNote: '请按原稿顺序在 B 站专栏编辑器插入正文配图，位置可在各段正文之间调整。',
    bodyLabel: 'B 站专栏正文配图下载顺序',
    coverLabel: 'B 站专栏封面',
  },
  medium: {
    bodyTitle: 'Medium 正文配图原图',
    bodyNote: '请按此顺序逐张上传并插入同一个 Medium 草稿，保留标题与正文，图注留空，图片不加链接。',
    bodyLabel: 'Medium 正文配图下载顺序',
  },
} satisfies Record<PublicationAssetPlatform, { bodyTitle: string; bodyNote: string; bodyLabel: string; coverLabel?: string }>;

function BodyImages({ refs, platformId }: { refs?: readonly string[]; platformId: PublicationAssetPlatform }) {
  if (!refs?.length) return null;
  const copy = platformCopy[platformId];
  return <div className="detail-block">
    <h3>{copy.bodyTitle}</h3>
    <p className="quiet">{copy.bodyNote}</p>
    <ol className="publication-image-selection" aria-label={copy.bodyLabel}>
      {refs.map((id, index) => assetIdPattern.test(id) ? <li key={`${id}:${index}`}>
        <img src={assetContent(id)} alt="" loading="lazy" decoding="async" />
        <a className="btn" href={assetContent(id)} download>下载第 {index + 1} 张正文原图</a>
      </li> : <li key={`${id}:${index}`}>第 {index + 1} 张配图素材编号无效，请在草稿中重新选择。</li>)}
    </ol>
  </div>;
}

export function PublicationAssets({ platformId, coverRef, dayuCover, baijiahaoAdditionalCoverRefs, imageRefs }: {
  platformId: PublicationAssetPlatform; coverRef?: string; dayuCover?: DayuCover;
  baijiahaoAdditionalCoverRefs?: readonly [string, string]; imageRefs?: readonly string[];
}) {
  if (platformId === 'medium') return <BodyImages refs={imageRefs} platformId={platformId} />;
  const copy = platformCopy[platformId];
  const coverRefs = coverRef ? platformId === 'dayu' ? dayuCoverRefs(coverRef, dayuCover) :
    platformId === 'baijiahao' ? baijiahaoCoverRefs(coverRef, baijiahaoAdditionalCoverRefs) : [coverRef] : [];
  const verticalRef = platformId === 'dayu' ? dayuCover?.verticalRef : undefined;
  const coverLabel = (ref: string, index: number) => platformId === 'dayu' ?
    ref === verticalRef ? '竖版封面（3:4）' : `第 ${index + 1} 张横版封面` :
      platformId === 'baijiahao' ? `第 ${index + 1} 张封面（4:3 预览）` : copy.coverLabel;
  const coverAssets = coverRefs.map((ref, index) => ({ ref, index, label: coverLabel(ref, index), valid: assetIdPattern.test(ref) }));
  return <>
    {coverAssets.length ? platformId === 'dayu' || platformId === 'baijiahao' ? <ol className="publication-image-selection" aria-label={`${copy.coverLabel}设置顺序`}>
      {coverAssets.map(({ ref, index, label, valid }) => <li key={`${ref}:${index}`}>
        {valid ? <img src={assetContent(ref)} alt={label} loading="lazy" decoding="async" /> : null}
        {valid ? <a className="btn" href={assetContent(ref)} download>下载{label}原图</a> : <span>{label}素材编号无效，请在草稿中重新选择。</span>}
      </li>)}
    </ol> : <>
      <ul className="publication-images publication-cover" aria-label={copy.coverLabel}>
        {coverAssets.map(({ ref, index, label, valid }) => valid ? <li key={`${ref}:${index}`}>
          <img src={assetContent(ref)} alt={label} loading="lazy" decoding="async" />
        </li> : null)}
      </ul>
      {coverAssets.filter(asset => asset.valid).map(({ ref, index, label }) => <a key={`${ref}:${index}`} className="btn" href={assetContent(ref)} download>下载{label}原图</a>)}
    </> : null}
    <BodyImages refs={imageRefs} platformId={platformId} />
    {platformId === 'bilibili' && !coverRef && !imageRefs?.length ? <p className="quiet">本稿未登记封面或正文配图。</p> : null}
  </>;
}
