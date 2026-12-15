export function assessP2(
  checks: {
    duration: boolean
    stateChecks: boolean
    noUnexpectedErrors: boolean
    noHangs: boolean
  },
  serverDrift: number | null,
  supervisorDrift: number | null,
  maxRssDriftPercent: number | null,
) {
  let memory: 'pending_review' | 'passed' | 'failed' = 'pending_review'
  if (maxRssDriftPercent !== null && serverDrift !== null && supervisorDrift !== null) {
    memory = Math.max(serverDrift, supervisorDrift) <= maxRssDriftPercent ? 'passed' : 'failed'
  }
  let status: 'incomplete' | typeof memory = memory
  if (!checks.noUnexpectedErrors || !checks.noHangs || memory === 'failed') status = 'failed'
  else if (!checks.duration) status = 'incomplete'
  else if (!checks.stateChecks) status = 'failed'
  return { status, checks: { ...checks, memory } }
}
