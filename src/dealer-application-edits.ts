import { dealerProfileFields, fields, parseDealerProfile, parseDeliveryType } from './dealer-application-validation'

type DealerProfile = Record<typeof dealerProfileFields[number], string>

// Admins correct the profile and choose delivery. Credentials and consent stay with the original application.
export function prepareDealerEdits(rawEdits: unknown, current: DealerProfile) {
  const edits = rawEdits === undefined ? {} : fields(rawEdits, dealerProfileFields)
  const profile = parseDealerProfile({ ...current, ...edits })
  return { ...profile, store: { ...profile.store, store_type: parseDeliveryType(edits.store_type) } }
}
