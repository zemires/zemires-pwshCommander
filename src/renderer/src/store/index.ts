import { StoreCore } from './core'
import * as actions from './actions'
import * as drops from './drops'
import * as explain from './explain'
import * as agent from './agent'
import * as licence from './licence'
import * as listPopup from './listPopup'
import * as operations from './operations'
import * as forms from './forms'
import * as hotlist from './hotlist'
import * as panels from './panels'
import * as sessions from './sessions'
import * as usage from './usage'
import * as viewer from './viewer'

export type {
  ContextMenuItem,
  ContextMenuState,
  Dialog,
  ListPopup,
  MenuItem,
  Panel,
  PanelView,
  SessionInfo,
  Side,
  State,
} from './types'
export { other } from './types'
export { ACTION_TITLES } from './actions'

/**
 * The renderer's state and every action. StoreCore holds the state and the shared helpers; the
 * modules hold the rest as functions on `this: Store`, bound here so that `store.load(…)` works as before.
 */
export class Store extends StoreCore {
  readonly actions = actions.createActions(this)

  protected override onViewerClosed(path: string): void {
    this.refreshViewedFolder(path)
  }

  init = sessions.init
  startSession = sessions.startSession
  attachTerminal = sessions.attachTerminal
  noteTerminalSize = sessions.noteTerminalSize
  session = sessions.session
  updateSession = sessions.updateSession
  onEvent = sessions.onEvent
  onKeys = sessions.onKeys
  onJobs = sessions.onJobs
  toggleJobs = sessions.toggleJobs
  stopJob = sessions.stopJob
  clearJobs = sessions.clearJobs
  onUpdate = sessions.onUpdate
  askUpdate = sessions.askUpdate
  answerUpdate = sessions.answerUpdate
  checkUpdate = sessions.checkUpdate
  installUpdate = sessions.installUpdate
  initLicence = licence.initLicence
  chooseUsage = licence.chooseUsage
  askLicence = licence.askLicence
  answerCompanyDevice = licence.answerCompanyDevice
  setLicence = licence.setLicence
  registerLicence = licence.registerLicence
  removeLicence = licence.removeLicence
  newSession = sessions.newSession
  switchSession = sessions.switchSession
  cycleSession = sessions.cycleSession
  reloadKeys = sessions.reloadKeys
  closeSession = sessions.closeSession
  removeSession = sessions.removeSession
  openStart = panels.openStart
  onSelect = panels.onSelect
  selectNames = panels.selectNames
  load = panels.load
  toggleView = panels.toggleView
  setView = panels.setView
  toggleGallery = panels.toggleGallery
  usageAllowed = usage.usageAllowed
  toggleUsage = usage.toggleUsage
  enterUsage = usage.enterUsage
  leaveUsage = usage.leaveUsage
  startUsage = usage.startUsage
  usageLevel = usage.usageLevel
  applyUsage = usage.applyUsage
  onUsage = usage.onUsage
  usageListed = usage.usageListed
  usageRefresh = usage.usageRefresh
  stopUsage = usage.stopUsage
  usageSortBy = usage.usageSortBy
  setThumbSize = panels.setThumbSize
  stepThumbSize = panels.stepThumbSize
  goHistory = panels.goHistory
  historyStep = panels.historyStep
  historyMenu = panels.historyMenu
  openHotlist = hotlist.openHotlist
  toggleHotlist = hotlist.toggleHotlist
  reload = panels.reload
  reloadOnFocus = panels.reloadOnFocus
  decorFields = panels.decorFields
  onDecorate = panels.onDecorate
  decorError = panels.decorError
  scheduleDriveRefresh = panels.scheduleDriveRefresh
  arrange = panels.arrange
  previewConfig = panels.previewConfig
  saveConfig = panels.saveConfig
  applyHidden = panels.applyHidden
  cursorEntry = panels.cursorEntry
  targets = panels.targets
  pathsArg = panels.pathsArg
  panelModel = panels.panelModel
  moveCursor = panels.moveCursor
  moveTarget = panels.moveTarget
  moveBy = panels.moveBy
  clickRow = panels.clickRow
  startDrag = panels.startDrag
  selectTo = panels.selectTo
  selectRange = panels.selectRange
  toggle = panels.toggle
  openQuick = panels.openQuick
  setQuickText = panels.setQuickText
  searchStep = panels.searchStep
  closeQuick = panels.closeQuick
  applyFilter = panels.applyFilter
  calcDirSize = panels.calcDirSize
  openShortcut = panels.openShortcut
  selectWhere = panels.selectWhere
  activate = panels.activate
  menuTargets = panels.menuTargets
  openContextMenu = panels.openContextMenu
  openShellMenu = panels.openShellMenu
  shellMenuFor = panels.shellMenuFor
  closeContextMenu = panels.closeContextMenu
  commitRename = panels.commitRename
  cancelRename = panels.cancelRename
  sortBy = panels.sortBy
  setList = listPopup.setList
  closeList = listPopup.closeList
  listModel = listPopup.listModel
  listRunAction = listPopup.listRunAction
  listActionsMenu = listPopup.listActionsMenu
  listMove = listPopup.listMove
  listToggle = listPopup.listToggle
  listClick = listPopup.listClick
  listSelectTo = listPopup.listSelectTo
  listTargets = listPopup.listTargets
  listProvider = listPopup.listProvider
  listPathTargets = listPopup.listPathTargets
  listGoTo = listPopup.listGoTo
  listRun = listPopup.listRun
  listAction = listPopup.listAction
  listShellMenu = listPopup.listShellMenu
  listOpen = listPopup.listOpen
  runOnSelection = operations.runOnSelection
  maskDialog = operations.maskDialog
  transfer = operations.transfer
  copyHere = operations.copyHere
  transferDialog = operations.transferDialog
  dropFiles = operations.dropFiles
  dropVirtual = operations.dropVirtual
  copyVirtual = operations.copyVirtual
  onNativeDrag = drops.onNativeDrag
  dropHitAt = drops.dropHitAt
  setDropHover = drops.setDropHover
  toClipboard = operations.toClipboard
  copyPaths = operations.copyPaths
  copyPanelPath = operations.copyPanelPath
  pasteFiles = operations.pasteFiles
  askOverwrite = operations.askOverwrite
  showForm = forms.showForm
  dropForms = forms.dropForms
  formPreview = forms.formPreview
  formOk = forms.formOk
  formCancel = forms.formCancel
  keepFormValues = forms.keepFormValues
  browsePath = forms.browsePath
  dropOverwriteAsks = operations.dropOverwriteAsks
  answerOverwrite = operations.answerOverwrite
  permanentDelete = operations.permanentDelete
  remove = operations.remove
  removeDialog = operations.removeDialog
  pack = operations.pack
  unpack = operations.unpack
  find = operations.find
  drives = operations.drives
  openDrive = operations.openDrive
  viewItem = viewer.viewItem
  viewPath = viewer.viewPath
  viewFolder = viewer.viewFolder
  detachGallery = viewer.detachGallery
  viewStep = viewer.viewStep
  onView = viewer.onView
  prefetchRaw = viewer.prefetchRaw
  nextViewable = viewer.nextViewable
  refreshViewedFolder = viewer.refreshViewedFolder
  detachViewer = viewer.detachViewer
  reloadViewer = viewer.reloadViewer
  showViewerLoad = viewer.showViewerLoad
  openViewerWindow = viewer.openViewerWindow
  explain = explain.explain
  openExplain = explain.openExplain
  describeAll = explain.describeAll
  explainStep = explain.explainStep
  explainItem = explain.explainItem
  explainOverall = explain.explainOverall
  explainBusy = explain.explainBusy
  explainStop = explain.explainStop
  explainClose = explain.explainClose
  askExplainConsent = explain.askExplainConsent
  answerExplainConsent = explain.answerExplainConsent
  toggleExplainFactsOnly = explain.toggleExplainFactsOnly
  explainCopy = explain.explainCopy
  explainSave = explain.explainSave
  explainDetach = explain.explainDetach
  explainAskMore = explain.explainAskMore
  initAgent = agent.initAgent
  onAgentEvent = agent.onAgentEvent
  agentContextText = agent.agentContextText
  agentSend = agent.agentSend
  agentCancel = agent.agentCancel
  agentReset = agent.agentReset
  setAgentDock = agent.setAgentDock
  setAgentSize = agent.setAgentSize
  setAgentModel = agent.setAgentModel
  setAgentProvider = agent.setAgentProvider
  agentModels = agent.agentModels
  toggleAgent = agent.toggleAgent
  agentBusy = agent.agentBusy
  agentAdoptExplain = agent.agentAdoptExplain
  runAgentTool = agent.runAgentTool
  runChange = agent.runChange
  cardRun = agent.cardRun
  cardEdit = agent.cardEdit
  cardDecline = agent.cardDecline
  setAgentAllowChanges = agent.setAgentAllowChanges
  terminalText = agent.terminalText
  sendAgentCaps = agent.sendAgentCaps
  agentExplainError = agent.agentExplainError
  agentPrompt = agent.agentPrompt
  dispatch = actions.dispatch
  runBinding = actions.runBinding
  openToolbarMenu = actions.openToolbarMenu
  isPromptAction = actions.isPromptAction
  cycleFocus = actions.cycleFocus
}

export const store = new Store()
