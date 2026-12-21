import type { Action } from "@/lib/actions/define"
import {
  cancelScheduledRoom,
  createRoomAction,
  endRoom,
  joinRoom,
  listGroups,
  listRooms,
  moderateParticipant,
  scheduleRoom,
  updateScheduledRoom,
} from "@/lib/actions/rooms"
import {
  createGuestLink,
  guestLinkInfo,
  joinAsGuest,
  listGuestLinks,
  revokeGuestLink,
} from "@/lib/actions/guests"
import { recordAiUsage } from "@/lib/actions/ai-usage"
import {
  getLiveSummary,
  matchRecordingSpeakers,
  saveLiveSummary,
} from "@/lib/actions/live-summaries"
import { dashboard } from "@/lib/actions/dashboard"
import {
  getCloudStatus,
  linkCloud,
  retryRecordingCopy,
  unlinkCloud,
} from "@/lib/actions/cloud"
import {
  callRecordings,
  fileRecording,
  getRecording,
  keepRecordingAction,
  listMyRecordings,
  recordCall,
  recordingFile,
  recordingGaps,
  reportActivity,
  searchRecordings,
} from "@/lib/actions/recordings"
import {
  dismissStannyAction,
  inviteStannyAction,
  stannyStatus,
} from "@/lib/actions/stanny"
import { memberAvatar, whoami } from "@/lib/actions/users"

/** Every action, in the order MCP lists them. */
export const actions: Action[] = [
  whoami,
  memberAvatar,
  listRooms,
  listGroups,
  createRoomAction,
  scheduleRoom,
  updateScheduledRoom,
  cancelScheduledRoom,
  joinRoom,
  moderateParticipant,
  endRoom,
  inviteStannyAction,
  dismissStannyAction,
  stannyStatus,
  createGuestLink,
  listGuestLinks,
  revokeGuestLink,
  guestLinkInfo,
  joinAsGuest,
  dashboard,
  recordAiUsage,
  saveLiveSummary,
  getLiveSummary,
  matchRecordingSpeakers,
  recordingGaps,
  fileRecording,
  listMyRecordings,
  getRecording,
  searchRecordings,
  recordingFile,
  recordCall,
  callRecordings,
  reportActivity,
  keepRecordingAction,
  linkCloud,
  unlinkCloud,
  getCloudStatus,
  retryRecordingCopy,
]
