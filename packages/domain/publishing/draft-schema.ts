import { z } from 'zod';
import { isBaijiahaoImageSelection, isDayuCoverSelection } from '../../contracts/publishing-settings.ts';

const fileId = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
export function dayuCoverSchema(assetId: z.ZodType<string> = fileId) {
  return z.strictObject({ additionalHorizontalRefs: z.tuple([assetId, assetId]).optional(), verticalRef: assetId.optional() })
    .refine(value => value.additionalHorizontalRefs !== undefined || value.verticalRef !== undefined);
}

export const publicationDraftSchema = z.object({ title: z.string().max(300), body: z.string().max(50_000), bodyFormat: z.enum(['plain', 'markdown']),
  coverRef: fileId.optional(), baijiahaoAdditionalCoverRefs: z.tuple([fileId, fileId]).optional(), dayuCover: dayuCoverSchema().optional(), imageRefs: z.array(fileId).max(9).optional(), imageRequirement: z.enum(['required', 'absent']).optional(),
  wordMin: z.number().int().min(1).max(50_000).optional(), wordMax: z.number().int().min(1).max(50_000).optional() }).strict()
  .refine(value => value.dayuCover === undefined || isDayuCoverSelection(value.coverRef, value.dayuCover, value.imageRefs), { path: ['dayuCover'] })
  .refine(value => value.baijiahaoAdditionalCoverRefs === undefined || value.dayuCover === undefined &&
    isBaijiahaoImageSelection(value.coverRef, value.baijiahaoAdditionalCoverRefs, value.imageRefs), { path: ['baijiahaoAdditionalCoverRefs'] });
