import { GraphQLClient, gql } from 'graphql-request'

const HASURA_URL = process.env.NHOST_GRAPHQL_URL!
const ADMIN_SECRET = process.env.NHOST_ADMIN_SECRET!

const adminClient = new GraphQLClient(HASURA_URL, {
  headers: { 'x-hasura-admin-secret': ADMIN_SECRET }
})

type StepRun = {
  id: string
  step_id: string
  status: string
  step: { type: string; config: any; step_order: number }
}

// Runs steps starting from startIndex onward. Stops early on an approval_gate.
export async function executeSteps(workflowRunId: string, orgId: string, startIndex: number) {
  const { step_runs } = await adminClient.request(gql`
    query GetStepRuns($runId: uuid!) {
      step_runs(where: {workflow_run_id: {_eq: $runId}}, order_by: {step: {step_order: asc}}) {
        id step_id status
        step { type config step_order }
      }
    }
  `, { runId: workflowRunId })

  const steps: StepRun[] = step_runs

  for (let i = startIndex; i < steps.length; i++) {
    const stepRun = steps[i]

    await adminClient.request(gql`
      mutation SetRunning($id: uuid!) {
        update_step_runs_by_pk(pk_columns: {id: $id}, _set: {status: "running"}) { id }
      }
    `, { id: stepRun.id })

    if (stepRun.step.type === 'approval_gate') {
      await adminClient.request(gql`
        mutation Pause($id: uuid!, $runId: uuid!) {
          update_step_runs_by_pk(pk_columns: {id: $id}, _set: {status: "paused_awaiting_approval"}) { id }
          update_workflow_runs_by_pk(pk_columns: {id: $runId}, _set: {status: "paused"}) { id }
        }
      `, { id: stepRun.id, runId: workflowRunId })
      return { status: 'paused' }
    }

    let output: any = null
    let error: string | null = null
    let attempt = 0
    const maxAttempts = 2 // one retry

    while (attempt < maxAttempts) {
      attempt++
      try {
        output = await runStep(stepRun.step.type, stepRun.step.config)
        error = null
        break
      } catch (e: any) {
        error = e.message
      }
    }

    await adminClient.request(gql`
      mutation FinishStep($id: uuid!, $status: String!, $output: jsonb, $error: String, $attempts: Int!) {
        update_step_runs_by_pk(
          pk_columns: {id: $id},
          _set: {status: $status, output: $output, error: $error, attempt_count: $attempts}
        ) { id }
      }
    `, {
      id: stepRun.id,
      status: error ? 'failed' : 'succeeded',
      output,
      error,
      attempts: attempt
    })

    if (error) {
      await adminClient.request(gql`
        mutation FailRun($id: uuid!) {
          update_workflow_runs_by_pk(pk_columns: {id: $id}, _set: {status: "failed"}) { id }
        }
      `, { id: workflowRunId })
      return { status: 'failed' }
    }
  }

  // All steps done
  await adminClient.request(gql`
    mutation CompleteRun($id: uuid!, $orgId: uuid!) {
      update_workflow_runs_by_pk(pk_columns: {id: $id}, _set: {status: "completed", finished_at: "now()"}) { id }
      update_organizations_by_pk(pk_columns: {id: $orgId}, _inc: {quota_used: 1}) { id }
    }
  `, { id: workflowRunId, orgId })

  return { status: 'completed' }
}

async function runStep(type: string, config: any): Promise<any> {
  switch (type) {
    case 'llm_call':
      return callLLM(config)
    case 'http_request':
      return callHttp(config)
    case 'db_write':
      return { written: true } // TODO: real db_write logic next step
    case 'notify':
      return { notified: true } // implemented as event trigger separately, per spec
    case 'conditional_branch':
      return { branched: true } // TODO: real branch logic next step
    default:
      throw new Error(`Unknown step type: ${type}`)
  }
}

async function callLLM(config: any): Promise<any> {
  // TODO: real LLM API call — placeholder for now
  return { text: 'stubbed LLM response' }
}

async function callHttp(config: any): Promise<any> {
  const res = await fetch(config.url, { method: config.method || 'GET' })
  return await res.json()
}