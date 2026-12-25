/** Civil measurement provider for the geometry replay. */
import { basename } from 'node:path'

export const name = 'iax-shared-geometry-fixture'
export const inject = ['iaxAlgorithms']

/** @param {import('@deepseek-ai/cordis').Context} ctx - Headless profile scope. */
export function apply(ctx) {
  const unused = async () => ({ ok: false })
  ctx.effect(() => ctx.iaxAlgorithms.register('iac', {
    search: unused,
    describe: unused,
    run: unused,
    async measure(project, measurement) {
      if (basename(project) !== 'site.iac' || measurement.kind !== 'surface-difference'
        || measurement.existing_id !== 'existing' || measurement.design_id !== 'design') return { ok: false }
      return { ok: true, corpus: { metrics: { cut_m3: 4, fill_m3: 0, common_m2: 2 } } }
    },
  }))
}
