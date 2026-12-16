# Routine sweep deployment review

These units are proposals. Compare the installed schedule, user, paths, permissions and last successful action before approving any change. Keep one scheduler. The timer enables routine retries, lease releases, escalations and document publication. It never enables proven closure. Review a dry run with the guard in place first.

* Verify the service user has read access to the real ESTOP marker directory and no ability to clear it. Confirm that the guard and sidecar are the intended loopback services.
* Use a protected, service-specific environment file. Verify the existing scoped automation and worker credentials, company selection and optional writer and notification settings locally. Confirm the approved alert destination before enabling it.
* Migrate the existing sweeper state intact to the unit's dedicated state directory with only the service account able to write. Preserve retry caps and notification history. Keep the previous state and unit available for rollback. Check for equal state before switching schedulers.
* Confirm the installed command includes the routine retry flag alone. Compare the stored last sweep time and brief publication date with expected intervals. Check failed units and the last successful action separately. A timer firing or a successful exit during a stop does not prove work ran.

The guard requires explicit empty dependencies, a null unblock descriptor and a current system recovery event for automated closure. A candidate in the sweeper preview may still be refused by the guard. The upstream API has no atomic compare and swap. A manual edit can still race the final write. The detached OpenClaw fallback only resumes a transition it observed itself. A process death between writes may leave an issue parked for reconciliation.

The PC access script retains status and selected-port rollback. Existing public routes require a separate review. The wrapper handles process timeouts and catchable signals. Hard termination of the supervisor still needs OS-level lifetime management.
