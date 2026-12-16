import { renderEventMessage } from 'src/localization/translate'
import { EventMessageParams } from 'src/shared-types/event-messages'

// Spec 0078 (AC-7): an event that quotes someone (its `note` value) loses the words and nothing else. `noteErased`
// tells each app to write "(text erased)" there, and the English sentence is built again from what is left.
export function erasedNoteText(
  messageCode: string,
  params: EventMessageParams
): { messageParams: EventMessageParams; message: string } {
  const messageParams: EventMessageParams = { ...params, note: '', noteErased: true }
  return { messageParams, message: renderEventMessage('en', messageCode, messageParams) }
}
