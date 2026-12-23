export const earlyNote = (round) =>
  round.early === true ? `early result: ${round.jobsIn} of the ${round.jobsNeeded} jobs are in` : null

export const planTools = (round) => new Set(round.runs.filter((r) => r.paidBy === 'plan').map((r) => r.tool))
