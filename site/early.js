export const earlyNote = (round) =>
  round.early === true ? `early result: ${round.jobsIn} of the ${round.jobsNeeded} jobs are in` : null

export const homeNote = (round) =>
  round.home === true ? `Your own run, not verified, one job only.${round.exampleJob === true ? ' The job is an example.' : ''}` : null

export const planTools = (round) => new Set(round.runs.filter((r) => r.paidBy === 'plan').map((r) => r.tool))
