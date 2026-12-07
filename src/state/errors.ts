type StateErrorCode = 'state_read_failed' | 'state_write_failed' | 'state_invalid'
  | 'state_directory_unavailable' | 'lock_unavailable'
  | 'state_directory_unprotected' | 'ledger_file_unprotected' | 'center_cleanup_invalid' | 'center_cleanup_failed'

export class StateError extends Error {
  constructor(readonly code: StateErrorCode) {
    super(code)
    this.name = 'StateError'
  }
}
