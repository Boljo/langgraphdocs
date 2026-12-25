export type Tier = 'concept' | 'internals';

export interface LayerDef {
  id: 'layer-1' | 'layer-2' | 'layer-3' | 'layer-4';
  roman: 'I' | 'II' | 'III' | 'IV';
  number: 1 | 2 | 3 | 4;
  title: string;
  shortTitle: string;
}

export interface ConceptDef {
  order: number;
  code: string;
  id: string;
  title: string;
  layerId: LayerDef['id'];
  conceptDocPath: string;
  internalsDocPath: string;
  conceptSlug: string | undefined;
  internalsSlug: string;
  tier1Label: 'Overview' | 'Concept Overview';
}

export interface PageRouteDef {
  concept: ConceptDef;
  layer: LayerDef;
  tier: Tier;
  docPath: string;
  slug: string | undefined;
  url: string;
}

export const BASE_PATH = '/langgraphdocs';

export const LAYERS: LayerDef[] = [
  {
    id: 'layer-1',
    roman: 'I',
    number: 1,
    title: 'Pregel Runtime Foundation',
    shortTitle: 'I. Runtime Foundation',
  },
  {
    id: 'layer-2',
    roman: 'II',
    number: 2,
    title: 'Graph Authoring & Routing',
    shortTitle: 'II. Graph & Routing',
  },
  {
    id: 'layer-3',
    roman: 'III',
    number: 3,
    title: 'Persistence, Control & Observation',
    shortTitle: 'III. Persistence & Control',
  },
  {
    id: 'layer-4',
    roman: 'IV',
    number: 4,
    title: 'Composition & Agent Assembly',
    shortTitle: 'IV. Composition & Agents',
  },
];

export const CONCEPTS: ConceptDef[] = [
  {
    order: 1,
    code: '01',
    id: 'overview',
    title: 'Architecture Overview',
    layerId: 'layer-1',
    conceptDocPath: 'index.md',
    internalsDocPath: 'overview/internals.md',
    conceptSlug: undefined,
    internalsSlug: 'overview/internals',
    tier1Label: 'Concept Overview',
  },
  {
    order: 2,
    code: '02',
    id: 'channels',
    title: 'Channels',
    layerId: 'layer-1',
    conceptDocPath: 'channels/index.md',
    internalsDocPath: 'channels/internals.md',
    conceptSlug: 'channels',
    internalsSlug: 'channels/internals',
    tier1Label: 'Concept Overview',
  },
  {
    order: 3,
    code: '03',
    id: 'super-step-loop',
    title: 'The Super-Step Loop',
    layerId: 'layer-1',
    conceptDocPath: 'super-step-loop/index.md',
    internalsDocPath: 'super-step-loop/internals.md',
    conceptSlug: 'super-step-loop',
    internalsSlug: 'super-step-loop/internals',
    tier1Label: 'Concept Overview',
  },
  {
    order: 4,
    code: '04',
    id: 'state-schema',
    title: 'State Schemas and Reducers',
    layerId: 'layer-2',
    conceptDocPath: 'state-schema/index.md',
    internalsDocPath: 'state-schema/internals.md',
    conceptSlug: 'state-schema',
    internalsSlug: 'state-schema/internals',
    tier1Label: 'Concept Overview',
  },
  {
    order: 5,
    code: '05',
    id: 'compilation',
    title: 'Graph to Pregel Compilation',
    layerId: 'layer-2',
    conceptDocPath: 'compilation/index.md',
    internalsDocPath: 'compilation/internals.md',
    conceptSlug: 'compilation',
    internalsSlug: 'compilation/internals',
    tier1Label: 'Concept Overview',
  },
  {
    order: 6,
    code: '06',
    id: 'send-and-command',
    title: 'Send and Command',
    layerId: 'layer-2',
    conceptDocPath: 'send-and-command/index.md',
    internalsDocPath: 'send-and-command/internals.md',
    conceptSlug: 'send-and-command',
    internalsSlug: 'send-and-command/internals',
    tier1Label: 'Concept Overview',
  },
  {
    order: 7,
    code: '07',
    id: 'checkpointing',
    title: 'Checkpointing and Persistence',
    layerId: 'layer-3',
    conceptDocPath: 'checkpointing/index.md',
    internalsDocPath: 'checkpointing/internals.md',
    conceptSlug: 'checkpointing',
    internalsSlug: 'checkpointing/internals',
    tier1Label: 'Concept Overview',
  },
  {
    order: 8,
    code: '08',
    id: 'interrupts',
    title: 'Interrupts, Replay, and Resume',
    layerId: 'layer-3',
    conceptDocPath: 'interrupts/index.md',
    internalsDocPath: 'interrupts/internals.md',
    conceptSlug: 'interrupts',
    internalsSlug: 'interrupts/internals',
    tier1Label: 'Concept Overview',
  },
  {
    order: 9,
    code: '09',
    id: 'streaming',
    title: 'Streaming',
    layerId: 'layer-3',
    conceptDocPath: 'streaming/index.md',
    internalsDocPath: 'streaming/internals.md',
    conceptSlug: 'streaming',
    internalsSlug: 'streaming/internals',
    tier1Label: 'Concept Overview',
  },
  {
    order: 10,
    code: '10',
    id: 'retries-caching-timeouts',
    title: 'Retries, Caching, and Timeouts',
    layerId: 'layer-3',
    conceptDocPath: 'retries-caching-timeouts/index.md',
    internalsDocPath: 'retries-caching-timeouts/internals.md',
    conceptSlug: 'retries-caching-timeouts',
    internalsSlug: 'retries-caching-timeouts/internals',
    tier1Label: 'Concept Overview',
  },
  {
    order: 11,
    code: '11',
    id: 'subgraphs',
    title: 'Subgraphs',
    layerId: 'layer-4',
    conceptDocPath: 'subgraphs/index.md',
    internalsDocPath: 'subgraphs/internals.md',
    conceptSlug: 'subgraphs',
    internalsSlug: 'subgraphs/internals',
    tier1Label: 'Concept Overview',
  },
  {
    order: 12,
    code: '12',
    id: 'functional-api',
    title: 'Functional API',
    layerId: 'layer-4',
    conceptDocPath: 'functional-api/index.md',
    internalsDocPath: 'functional-api/internals.md',
    conceptSlug: 'functional-api',
    internalsSlug: 'functional-api/internals',
    tier1Label: 'Concept Overview',
  },
  {
    order: 13,
    code: '13',
    id: 'capstone-react-trace',
    title: 'Prebuilt Agent and End-to-End Trace',
    layerId: 'layer-4',
    conceptDocPath: 'capstone-react-trace/index.md',
    internalsDocPath: 'capstone-react-trace/internals.md',
    conceptSlug: 'capstone-react-trace',
    internalsSlug: 'capstone-react-trace/internals',
    tier1Label: 'Concept Overview',
  },
];

export function slugToUrl(slug: string | undefined): string {
  return slug ? `${BASE_PATH}/${slug}/` : `${BASE_PATH}/`;
}

export function getLayerById(layerId: LayerDef['id']): LayerDef {
  const layer = LAYERS.find((l) => l.id === layerId);
  if (!layer) {
    throw new Error(`Unknown layerId: ${layerId}`);
  }
  return layer;
}

export function getAllPageRoutes(): PageRouteDef[] {
  const routes: PageRouteDef[] = [];
  for (const concept of CONCEPTS) {
    const layer = getLayerById(concept.layerId);
    routes.push({
      concept,
      layer,
      tier: 'concept',
      docPath: concept.conceptDocPath,
      slug: concept.conceptSlug,
      url: slugToUrl(concept.conceptSlug),
    });
    routes.push({
      concept,
      layer,
      tier: 'internals',
      docPath: concept.internalsDocPath,
      slug: concept.internalsSlug,
      url: slugToUrl(concept.internalsSlug),
    });
  }
  return routes;
}

export function getNeighborConcepts(order: number): {
  prev: ConceptDef | undefined;
  next: ConceptDef | undefined;
} {
  return {
    prev: CONCEPTS.find((c) => c.order === order - 1),
    next: CONCEPTS.find((c) => c.order === order + 1),
  };
}
