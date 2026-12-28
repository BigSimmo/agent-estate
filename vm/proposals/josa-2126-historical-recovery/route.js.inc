    // Intentionally separate from /resolve: no issue write, reassignment or delivery.
    router.post("/issues/:id/recovery-actions/record-historical", validate(z.object({
        actionId: z.string().uuid(), runId: z.string().uuid(), predecessorRunId: z.string().uuid().nullable(),
        originalAgentId: z.string().uuid(), currentAgentId: z.string().uuid(),
        expectedUpdatedAt: z.string().datetime(), statusVersion: z.number().int().nonnegative(),
        releaseHistoricalHold: z.literal(true), providerStopped: z.literal(true), actionOutcome: z.literal("not_performed"),
        outcomeEvidence: z.string().trim().min(20).max(12000),
    }).strict()), async (req, res) => {
        assertBoard(req);
        const existing = await getAccessibleResource(req, res, svc.getById(req.params.id), "Issue not found");
        if (!existing || !(await assertIssueReadAllowed(req, res, existing))) return;
        if (await assertLowTrustControlPlaneDenied(req, res, existing.companyId, existing)) return;
        const actor = getActorInfo(req);
        const companyId = existing.companyId, issueId = existing.id, q = req.body;
        const permission = await access.decide({ actor: req.actor, action: "runtime:manage",
            resource: { type: "company", companyId } });
        if (!permission.allowed || !req.actor.userId || actor.actorId !== req.actor.userId)
            throw forbidden("A board operator with runtime management authority is required.");
        await db.transaction(async (tx) => {
            const [issue] = await tx.select().from(issueRows).where(and(
                eq(issueRows.companyId, companyId), eq(issueRows.id, issueId))).for("update");
            if (!issue || await recoveryActionsSvc.getActiveForIssue(companyId, issueId, tx))
                throw conflict("Task missing or active recovery in progress.");
            const [action] = await tx.select().from(issueRecoveryActions).where(and(
                eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
                eq(issueRecoveryActions.id, q.actionId))).for("update");
            const [run] = await tx.select().from(heartbeatRuns).where(and(
                eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, q.runId))).for("update");
            const [live] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
                eq(heartbeatRuns.companyId, companyId),
                or(eq(heartbeatRuns.retryOfRunId, q.runId), and(
                    inArray(heartbeatRuns.status, ["running", "queued", "scheduled_retry"]),
                    or(eq(heartbeatRuns.nativeIssueId, issueId), eq(heartbeatRuns.issueId, issueId),
                       sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`))))).limit(1);
            const [pending] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
                eq(agentWakeupRequests.companyId, companyId),
                inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"]),
                sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`)).limit(1);
            const [other] = await tx.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
                eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
                sql`${issueRecoveryActions.id} <> ${q.actionId}`,
                sql`${issueRecoveryActions.evidence}#>>'{automaticRecovery,replay}' = 'blocked'`)).limit(1);
            if (!checkReceipt({ issue, run, action, request: q, busy: !!live || !!pending || !!other }))
                throw conflict("Historical receipt no longer matches this settled failure.");
            await requireRecoveryActionAuthority(req, issue, issueRecoveryActionReadModel(action),
                { source: "recovery_action_resolution" });
            await requireRecoverySourceMutationAuthority(req, issue);
            await verifyHistoricalStop(tx, companyId, run);
            const decision = { runId: run.id, providerStopped: true,
                actionOutcome: "not_performed", outcomeEvidence: q.outcomeEvidence };
            await markExecutionReconciliation(tx, action, decision, actor.actorId, undefined,
                { historicalReceiptOnly: true });
            await logActivity(tx, { companyId, actorType: actor.actorType, actorId: actor.actorId,
                action: "issue.historical_execution_recorded", entityType: "issue", entityId: issueId,
                details: { actionId: action.id, runId: run.id, originalAgentId: run.agentId,
                    currentAgentId: issue.assigneeAgentId, statusVersion: issue.statusVersion,
                    expectedUpdatedAt: q.expectedUpdatedAt, continuation: false } });
        }, { isolationLevel: "serializable" });
        res.json({ issueId, actionId: q.actionId, runId: q.runId, continuation: false });
    });
