/**
 * 部署形态。
 *
 * 本产品当前自用：由 baizhi-ops 统一入口进入，只需要任务、浏览器、自动化、
 * 采集、发文、资料库和用量。商业化能力（额度售卖、对外接入审批、跨工作区迁移）
 * 默认关闭，代码保留在 `full` 形态下，便于以后真的对外交付时打开。
 *
 * APP_EDITION=internal（默认）| full
 */
export type AppEdition = 'internal' | 'full';

export type AppFeature =
  /** 额度与成本：百智云积分预算、模型 Token 预算、模型单价与成本估算。 */
  | 'billing'
  /** 对外开通：申请密钥、审批外部接入、外部模型委托。 */
  | 'onboarding'
  /** 跨工作区迁移：素材/资料库/发文备份的恢复与转入、业务快照导入。 */
  | 'migration';

const MATRIX: Record<AppEdition, Record<AppFeature, boolean>> = {
  internal: { billing: false, onboarding: false, migration: false },
  full: { billing: true, onboarding: true, migration: true },
};

export function readAppEdition(value: string | undefined | null): AppEdition {
  return value?.trim().toLowerCase() === 'full' ? 'full' : 'internal';
}

/**
 * 未显式设置 `APP_EDITION` 时按内部自用处理：本产品当前是内部工具，
 * 只有明确写 `APP_EDITION=full` 才恢复额度、对外接入审批与跨工作区迁移。
 */
export function resolveAppEdition(value: string | undefined | null): AppEdition {
  return readAppEdition(value);
}

export function appFeatures(edition: AppEdition): Record<AppFeature, boolean> {
  return { ...MATRIX[edition] };
}

export function editionLabel(edition: AppEdition) {
  return edition === 'internal' ? '内部自用' : '完整版';
}

/** 关闭该能力时返回给前端/接口的统一说明，避免各处文案不一致。 */
export function featureDisabledMessage(feature: AppFeature) {
  switch (feature) {
    case 'billing':
      return '当前部署形态不启用额度与成本功能。';
    case 'onboarding':
      return '当前部署形态不启用对外接入审批。MCP 使用部署环境中的固定接入令牌。';
    case 'migration':
      return '当前部署形态不启用跨工作区恢复与转入，导出与整套部署归档仍然可用。';
  }
}
