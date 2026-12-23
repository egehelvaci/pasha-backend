import { dealerProfileFields, fields, parseDealerProfile } from './dealer-application-validation'

type DealerProfile = Record<typeof dealerProfileFields[number], string>

// Only the submitted profile can be corrected. Credentials and consent stay with the original application.
export function prepareDealerEdits(rawEdits: unknown, current: DealerProfile) {
  const edits = rawEdits === undefined ? {} : fields(rawEdits, dealerProfileFields)
  return parseDealerProfile({ ...current, ...edits })
}
