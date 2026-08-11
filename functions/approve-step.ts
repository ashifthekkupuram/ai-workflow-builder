import type { Request, Response } from 'express'
import { GraphQLClient, gql } from 'graphql-request'
import { executeSteps } from './_lib/execute-steps'

const HASURA_URL = process.env.NHOST_GRAPHQL_URL!
const ADMIN_SECRET = process.env.NHOST_ADMIN_SECRET!

const adminClient = new GraphQLClient(HASURA_URL, {
  headers: { 'x-hasura-admin-secret': ADMIN_SECRET }
})

export default async (req: Request, res: Response) => {
  const { input, session_variables } = req.body
  const { step_run_id } = input
  const callerId = session_variables['x-hasura-user-id']

  // 1. Look up this step_run, its workflow_run, org, and its position (step_order)
  const { step_runs_by_pk } = await adminClient.request(gql`
    query GetStepRunOrg($id: uuid!) {
      step_runs_by_pk(id: $id) {
        status
        workflow_run { id org_id }
        step { step_order }
      }
    }
  `, { id: step_run_id })

  if (!step_runs_by_pk) {
    return res.status(404).json({ message: 'Step run not found' })
  }
  if (step_runs_by_pk.status !== 'paused_awaiting_approval') {
    return res.status(400).json({ message: 'This step is not awaiting approval' })
  }

  const workflowRunId = step_runs_by_pk.workflow_run.id
  const orgId = step_runs_by_pk.workflow_run.org_id

  // 2. Re-check caller's role server-side — never trust the client's asserted role
  const { org_members } = await adminClient.request(gql`
    query CheckRole($orgId: uuid!, $userId: uuid!) {
      org_members(where: {org_id: {_eq: $orgId}, user_id: {_eq: $userId}}) {
        role
      }
    }
  `, { orgId, userId: callerId })

  const role = org_members[0]?.role
  if (!role || !['owner', 'editor'].includes(role)) {
    return res.status(403).json({ message: 'Not authorized to approve this step' })
  }

  // 3. Mark this step approved and succeeded
  await adminClient.request(gql`
    mutation ApproveStep($id: uuid!, $approvedBy: uuid!) {
      update_step_runs_by_pk(
        pk_columns: {id: $id},
        _set: {status: "succeeded", approved_by: $approvedBy, approved_at: "now()"}
      ) { id }
    }
  `, { id: step_run_id, approvedBy: callerId })

  // 4. Figure out this step's position in the ordered list, so we know where to resume.
  //    We can't just use step_order directly as the array index — step_order is a
  //    user-assigned integer (1, 2, 3...) that happens to align with index only if
  //    steps are contiguous and start at 0. Re-fetching the full ordered list and
  //    finding this step's position is the reliable way, regardless of how step_order
  //    values are assigned.
  const { step_runs: allStepRuns } = await adminClient.request(gql`
    query GetAllStepRuns($runId: uuid!) {
      step_runs(where: {workflow_run_id: {_eq: $runId}}, order_by: {step: {step_order: asc}}) {
        id
      }
    }
  `, { runId: workflowRunId })

  const currentIndex = allStepRuns.findIndex((s: any) => s.id === step_run_id)

  if (currentIndex === -1) {
    // Shouldn't happen given the checks above, but fail loudly rather than
    // silently resuming from the wrong place if it ever does.
    return res.status(500).json({ message: 'Could not locate step in run order' })
  }

  // 5. Resume execution from the step immediately after this one
  const result = await executeSteps(workflowRunId, orgId, currentIndex + 1)

  res.status(200).json({ step_run_id, status: result.status })
}