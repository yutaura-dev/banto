import { loadAgentDefinitions } from "../../src/agent-definition";
import { mainInstructions } from "../../src/main/instructions";
import { workerInstructions } from "../../src/worker/instructions";

/** リポジトリの agents/<id>/ の定義。テストでも、起動のときと同じ定義から役割の文を組み立てて確かめる */
export const AGENT_DEFINITIONS = await loadAgentDefinitions();

/** チーフの役割の文（基盤の決まりの文と、定義の役割の文）。起動のときに組み立てるものと同じ */
export const MAIN_INSTRUCTIONS = mainInstructions(AGENT_DEFINITIONS.chief);

/** 担当の役割の文（基盤の決まりの文と、定義の役割の文）。起動のときに組み立てるものと同じ */
export const WORKER_INSTRUCTIONS = workerInstructions(AGENT_DEFINITIONS.developer);

export const DEFAULT_PERSONAS = { chief: AGENT_DEFINITIONS.chief.persona, developer: AGENT_DEFINITIONS.developer.persona };
