//! Windows-only process tuning for long-lived daemons.

/// Disable Windows 11 **Efficiency mode** / EcoQoS throttling on the current process.
///
/// When enabled, the scheduler can suspend a background `laji serve` while its TCP listener
/// stays open: clients see a live port but gRPC RPCs time out (`Deadline exceeded`).
/// Best-effort: older Windows builds may ignore the call.
#[cfg(windows)]
pub fn disable_efficiency_throttling() {
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, ProcessPowerThrottling, SetProcessInformation,
        PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        PROCESS_POWER_THROTTLING_STATE,
    };

    let mut state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        StateMask: 0,
    };
    unsafe {
        let _ = SetProcessInformation(
            GetCurrentProcess(),
            ProcessPowerThrottling,
            &mut state as *mut _ as *mut _,
            std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
        );
    }
}

#[cfg(not(windows))]
pub fn disable_efficiency_throttling() {}
