/**
 * RavenVault Episodic Extractor: Exponential salience decay, causal-chain DAG traversal, and story-arc summaries.
 */
import { sanitizeInlineText } from '../doc-compiler.mjs';
import {
    DEFAULT_NARRATIVE_CLOCK,
    normalizeNarrativeClock,
    sanitizeEventDay,
    sanitizeEventTimeLabel,
} from '../temporal-anchor.mjs';
import {
    clamp,
    compareEdgesChronologically,
    computeEffectiveSalience,
    escapePromptTokens,
    getArcId,
    getCausedByEdgeId,
    getEdgeId,
    getEdgeKind,
    getSourceMesId,
    getThreadStatus,
    getValidFromTick,
    getVisibility,
    isPlainObject,
    isUnresolvedThreadEdge,
    sanitizeFastId,
    toFiniteNumber,
} from './prompts.mjs';

function compareIndexedCausalNodes(a, b) {
    const tickDiff = a.tick - b.tick;
    if (tickDiff !== 0) return tickDiff;
    const mesDiff = a.mesId - b.mesId;
    if (mesDiff !== 0) return mesDiff;
    if (a.id === b.id) return 0;
    return a.id.localeCompare(b.id);
}

function buildCausalGraphIndex(edges, {
    escapeMacros = false,
    includeSecretFalseBeliefs = false,
    epistemicFilter = null,
    projectEdges = false,
} = {}) {
    const list = Array.isArray(edges) ? edges : [];
    const nodesById = new Map();
    const fmt = escapeMacros ? val => escapePromptTokens(val ?? '') : val => String(val ?? '');

    for (const edge of list) {
        if (!edge || typeof edge !== 'object') continue;
        if (!includeSecretFalseBeliefs && edge.isFalseBelief && getVisibility(edge) !== 'public') {
            continue;
        }
        if (typeof epistemicFilter === 'function' && !epistemicFilter(edge)) {
            continue;
        }
        const id = getEdgeId(edge);
        if (!id) continue;
        const tick = getValidFromTick(edge);
        const mesId = getSourceMesId(edge);
        let projected = null;
        if (projectEdges) {
            const isFb = Boolean(edge.isFalseBelief ?? edge.is_false_belief);
            const maskClock = isFb && getVisibility(edge) !== 'public';
            const rawEventTime = isFb
                ? ''
                : (edge.eventTimeLabel !== undefined ? edge.eventTimeLabel : edge.event_time_label);
            const cleanEventTime = typeof rawEventTime === 'string' && rawEventTime
                ? sanitizeEventTimeLabel(rawEventTime)
                : '';
            const rawEventDay = isFb
                ? null
                : (edge.eventDay !== undefined ? edge.eventDay : edge.event_day);
            const cleanEventDay = rawEventDay !== undefined && rawEventDay !== null && rawEventDay !== ''
                ? sanitizeEventDay(rawEventDay)
                : null;
            const rawEpoch = maskClock ? 0 : (edge.timeEpoch !== undefined ? edge.timeEpoch : edge.time_epoch);
            const rawDay = maskClock ? 0 : (edge.storyDay !== undefined ? edge.storyDay : edge.story_day);
            const clock = (rawEpoch || rawDay)
                ? normalizeNarrativeClock({ timeEpoch: rawEpoch, storyDay: rawDay })
                : DEFAULT_NARRATIVE_CLOCK;
            projected = {
                edgeId: id,
                factText: fmt(edge.factText ?? edge.fact_text ?? ''),
                subjectRaw: fmt(edge.subjectRaw ?? edge.subject_raw ?? edge.subject ?? ''),
                predicate: fmt(edge.predicate ?? ''),
                objectRaw: fmt(edge.objectRaw ?? edge.object_raw ?? edge.object ?? ''),
                validFromTick: tick,
                storyTimeLabel: fmt(edge.storyTimeLabel ?? edge.story_time_label ?? ''),
                eventTimeLabel: cleanEventTime ? fmt(cleanEventTime) : '',
                timeEpoch: clock.timeEpoch,
                storyDay: clock.storyDay,
                eventDay: cleanEventDay,
                threadStatus: edge.threadStatus ?? edge.thread_status ?? 'none',
            };
        }
        nodesById.set(id, {
            id,
            edge,
            projected,
            rawParentId: getCausedByEdgeId(edge),
            parentNode: null,
            children: [],
            tick,
            mesId,
        });
    }

    for (const node of nodesById.values()) {
        if (!node.rawParentId) continue;
        const parentNode = nodesById.get(node.rawParentId) ?? null;
        if (!parentNode) continue;
        node.parentNode = parentNode;
        parentNode.children.push(node);
    }

    for (const node of nodesById.values()) {
        if (node.children.length > 1) {
            node.children.sort(compareIndexedCausalNodes);
        }
    }

    return nodesById;
}

function traverseIndexedCausalChain(nodesById, cleanAnchorId, safeMaxDepth, {
    useProjected = false,
    ancestorMemo = null,
} = {}) {
    const anchorNode = nodesById.get(cleanAnchorId);
    if (!anchorNode) {
        return {
            anchorEdgeId: cleanAnchorId,
            chain: [],
            depth: 0,
            hasCycleWarning: false,
        };
    }

    const pickItem = node => (useProjected ? node.projected : node.edge);

    if (safeMaxDepth === 0 || (!anchorNode.parentNode && anchorNode.children.length === 0 && anchorNode.rawParentId !== cleanAnchorId)) {
        return {
            anchorEdgeId: cleanAnchorId,
            chain: [pickItem(anchorNode)],
            depth: 1,
            hasCycleWarning: false,
        };
    }

    let hasCycleWarning = false;
    const visited = new Set([cleanAnchorId]);

    // Walk backward toward root causes (reusing cycle-free rooted-tree ancestor paths in O(1)).
    let ancestorNodes;
    const ancestorsReversed = [];
    let current = anchorNode;
    let terminatedInRootedTree = false;
    let hitMemoSuffix = null;
    for (let step = 0; step < safeMaxDepth; step++) {
        const rawParentId = current.rawParentId;
        if (!rawParentId) {
            terminatedInRootedTree = true;
            break;
        }
        if (visited.has(rawParentId)) {
            hasCycleWarning = true;
            break;
        }
        const parentNode = current.parentNode;
        if (!parentNode) {
            terminatedInRootedTree = true;
            break;
        }
        const cachedParentAncestors = ancestorMemo ? ancestorMemo.get(parentNode.id) : undefined;
        if (cachedParentAncestors !== undefined) {
            visited.add(parentNode.id);
            ancestorsReversed.push(parentNode);
            const remainingBudget = safeMaxDepth - (step + 1);
            if (remainingBudget > 0 && cachedParentAncestors.length > 0) {
                hitMemoSuffix = cachedParentAncestors.length > remainingBudget
                    ? cachedParentAncestors.slice(cachedParentAncestors.length - remainingBudget)
                    : cachedParentAncestors;
                for (let k = 0; k < hitMemoSuffix.length; k++) {
                    visited.add(hitMemoSuffix[k].id);
                }
            }
            terminatedInRootedTree = true;
            break;
        }
        visited.add(parentNode.id);
        ancestorsReversed.push(parentNode);
        current = parentNode;
        if (step + 1 === safeMaxDepth && (!current.rawParentId || !current.parentNode)) {
            terminatedInRootedTree = true;
        }
    }
    const immediateAncestors = ancestorsReversed.reverse();
    ancestorNodes = hitMemoSuffix
        ? [...hitMemoSuffix, ...immediateAncestors]
        : immediateAncestors;
    if (ancestorMemo && !hasCycleWarning && terminatedInRootedTree) {
        ancestorMemo.set(cleanAnchorId, ancestorNodes);
    }

    // Walk forward toward downstream consequences (BFS up to `safeMaxDepth` hops from anchor).
    const descendants = [];
    let maxForwardDepth = 0;
    if (anchorNode.children.length > 0) {
        const queue = [{ node: anchorNode, hop: 0 }];
        let qIdx = 0;
        let needsHopSort = false;
        while (qIdx < queue.length) {
            const { node, hop } = queue[qIdx++];
            if (hop >= safeMaxDepth) continue;
            const children = node.children;
            if (children.length > 1 && hop + 1 < safeMaxDepth) {
                needsHopSort = true;
            }
            for (let c = 0; c < children.length; c++) {
                const childNode = children[c];
                if (visited.has(childNode.id)) {
                    hasCycleWarning = true;
                    continue;
                }
                visited.add(childNode.id);
                const nextHop = hop + 1;
                if (nextHop > maxForwardDepth) {
                    maxForwardDepth = nextHop;
                }
                descendants.push({ node: childNode, hop: nextHop });
                if (nextHop < safeMaxDepth && childNode.children.length > 0) {
                    queue.push({ node: childNode, hop: nextHop });
                }
            }
        }
        if (needsHopSort && descendants.length > 1) {
            descendants.sort((a, b) => (a.hop - b.hop) || compareIndexedCausalNodes(a.node, b.node));
        }
    }

    const chain = new Array(ancestorNodes.length + 1 + descendants.length);
    let outIdx = 0;
    for (let i = 0; i < ancestorNodes.length; i++) {
        chain[outIdx++] = pickItem(ancestorNodes[i]);
    }
    chain[outIdx++] = pickItem(anchorNode);
    for (let i = 0; i < descendants.length; i++) {
        chain[outIdx++] = pickItem(descendants[i].node);
    }

    return {
        anchorEdgeId: cleanAnchorId,
        chain,
        depth: 1 + ancestorNodes.length + maxForwardDepth,
        hasCycleWarning,
    };
}

/**
 * Walks `causedByEdgeId` backward (ancestors) and forward (descendants) with cycle detection.
 * Returns chronological chain ordered `root-cause -> ... -> anchor -> ... -> outcomes`.
 */
export function buildCausalChain(edges, anchorEdgeId, { maxDepth = 6 } = {}) {
    const cleanAnchorId = sanitizeInlineText(anchorEdgeId);
    const safeMaxDepth = clamp(Math.floor(toFiniteNumber(maxDepth, 6)), 0, 64);
    const nodesById = buildCausalGraphIndex(edges, { includeSecretFalseBeliefs: true, projectEdges: false });
    return traverseIndexedCausalChain(nodesById, cleanAnchorId, safeMaxDepth, { useProjected: false });
}

/**
 * Batch `O(N · maxDepth)` causal chain builder (M12).
 * Indexes `byId` and sorted `children` ONCE across `edges` instead of rebuilding the graph
 * per anchor edge (`<5ms` at 600–2,000 edges vs `116ms–1.3s` for `O(N²)` per-edge rebuilds).
 *
 * Supports both `(edges, targetEdgeIds, opts)` and `(edges, opts)` signatures.
 */
export function buildCausalChainsMap(edges, targetEdgeIdsOrOpts = undefined, maybeOpts = undefined) {
    const out = {};
    if (!Array.isArray(edges) || edges.length === 0) return out;

    let explicitTargetIds = null;
    let opts = {};
    if (Array.isArray(targetEdgeIdsOrOpts) || targetEdgeIdsOrOpts instanceof Set) {
        explicitTargetIds = targetEdgeIdsOrOpts;
        opts = isPlainObject(maybeOpts) ? maybeOpts : {};
    } else if (isPlainObject(targetEdgeIdsOrOpts)) {
        opts = targetEdgeIdsOrOpts;
        if (Array.isArray(opts.targetEdgeIds) || opts.targetEdgeIds instanceof Set) {
            explicitTargetIds = opts.targetEdgeIds;
        }
    } else if (isPlainObject(maybeOpts)) {
        opts = maybeOpts;
        if (Array.isArray(opts.targetEdgeIds) || opts.targetEdgeIds instanceof Set) {
            explicitTargetIds = opts.targetEdgeIds;
        }
    }

    const safeMaxDepth = clamp(Math.floor(toFiniteNumber(opts.maxDepth, 6)), 0, 64);
    const escapeMacros = opts.escapeMacros === true;
    const includeSingletons = opts.includeSingletons === true;
    const rawEdges = opts.rawEdges === true;
    const includeSecretFalseBeliefs = opts.includeSecretFalseBeliefs === true;
    const epistemicFilter = typeof opts.epistemicFilter === 'function' ? opts.epistemicFilter : null;

    const nodesById = buildCausalGraphIndex(edges, {
        escapeMacros,
        includeSecretFalseBeliefs,
        epistemicFilter,
        projectEdges: !rawEdges,
    });
    if (nodesById.size === 0) return out;

    const ancestorMemo = new Map();
    const isAllIndexedKeys = explicitTargetIds === null;
    const targetIterable = isAllIndexedKeys ? nodesById.keys() : explicitTargetIds;
    const seen = isAllIndexedKeys ? null : new Set();

    for (const rawId of targetIterable) {
        let id;
        if (isAllIndexedKeys) {
            id = rawId;
        } else {
            if (typeof rawId !== 'string') continue;
            id = sanitizeFastId(rawId);
            if (!id || seen.has(id)) continue;
            seen.add(id);
        }

        const anchorNode = nodesById.get(id);
        if (!anchorNode) continue;

        // Fast O(1) singleton skip when node has no in-graph parent, no children, and no self-loop.
        if (
            !includeSingletons
            && (safeMaxDepth === 0 || (!anchorNode.parentNode && anchorNode.children.length === 0 && anchorNode.rawParentId !== id))
        ) {
            continue;
        }

        const built = traverseIndexedCausalChain(nodesById, id, safeMaxDepth, {
            useProjected: !rawEdges,
            ancestorMemo,
        });
        if (!includeSingletons && built.chain.length <= 1) continue;

        Object.defineProperty(out, id, {
            value: {
                anchorEdgeId: built.anchorEdgeId,
                depth: built.depth,
                hasCycleWarning: Boolean(built.hasCycleWarning),
                chain: built.chain,
            },
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }

    return out;
}

/**
 * Groups active edges by `arcId` and computes progression telemetry + causal depth + salience.
 */
export function summarizeStoryArcs(edges, { currentTick = 0 } = {}) {
    const safeCurrentTick = toFiniteNumber(currentTick, 0);
    const list = Array.isArray(edges) ? edges.filter(e => e && typeof e === 'object') : [];

    const byArc = new Map();
    const activeArcIds = new Set();

    for (const edge of list) {
        const arcId = getArcId(edge);
        if (!arcId) continue;
        if (!byArc.has(arcId)) {
            byArc.set(arcId, []);
        }
        byArc.get(arcId).push(edge);
        if (isUnresolvedThreadEdge(edge)) {
            activeArcIds.add(arcId);
        }
    }

    // Iterative O(V) functional-graph walk: zero recursion overflow on 15,000+ chains
    // and exact cycle lengths (1 on self-loops, 2 on 2-node cycles) (M17).
    const computeArcChainDepth = arcEdges => {
        const edgeById = new Map();
        for (const e of arcEdges) {
            const id = getEdgeId(e);
            if (id) edgeById.set(id, e);
        }
        if (edgeById.size === 0) {
            return arcEdges.length > 0 ? 1 : 0;
        }

        const depth = new Map();
        let maxDepth = 0;

        for (const startId of edgeById.keys()) {
            if (depth.has(startId)) continue;

            const path = [];
            const pathIndex = new Map();
            let curr = startId;

            while (curr && !depth.has(curr) && !pathIndex.has(curr)) {
                pathIndex.set(curr, path.length);
                path.push(curr);
                const edge = edgeById.get(curr);
                const parentId = edge ? getCausedByEdgeId(edge) : null;
                curr = (parentId && edgeById.has(parentId)) ? parentId : null;
            }

            let tailDepth = 0;
            let prefixEnd = path.length;

            if (curr && depth.has(curr)) {
                tailDepth = depth.get(curr);
            } else if (curr && pathIndex.has(curr)) {
                const cycleStart = pathIndex.get(curr);
                const cycleLen = path.length - cycleStart;
                for (let i = cycleStart; i < path.length; i++) {
                    depth.set(path[i], cycleLen);
                    if (cycleLen > maxDepth) maxDepth = cycleLen;
                }
                tailDepth = cycleLen;
                prefixEnd = cycleStart;
            }

            let d = tailDepth;
            for (let i = prefixEnd - 1; i >= 0; i--) {
                d += 1;
                depth.set(path[i], d);
                if (d > maxDepth) maxDepth = d;
            }
        }

        return maxDepth || (arcEdges.length > 0 ? 1 : 0);
    };

    const summaries = [];
    for (const [arcId, arcEdges] of byArc.entries()) {
        const sortedEdges = [...arcEdges].sort(compareEdgesChronologically);
        let openCount = 0;
        let progressedCount = 0;
        let resolvedCount = 0;
        let maxSalience = 0;
        let latestTick = 0;

        for (const edge of sortedEdges) {
            const status = getThreadStatus(edge);
            const kind = getEdgeKind(edge);
            if (status === 'open' || (kind === 'plot_thread' && status === 'none')) {
                openCount += 1;
            } else if (status === 'progressed') {
                progressedCount += 1;
            } else if (status === 'resolved') {
                resolvedCount += 1;
            }

            const sal = computeEffectiveSalience(edge, { currentTick: safeCurrentTick, activeArcIds });
            if (sal > maxSalience) maxSalience = sal;
            const tick = getValidFromTick(edge);
            if (tick > latestTick) latestTick = tick;
        }

        const isUnresolved = (openCount + progressedCount) > 0;
        summaries.push({
            arcId,
            totalEdges: sortedEdges.length,
            openCount,
            progressedCount,
            resolvedCount,
            isUnresolved,
            maxSalience,
            latestTick,
            chainDepth: computeArcChainDepth(sortedEdges),
            edges: sortedEdges,
        });
    }

    summaries.sort((a, b) => {
        if (a.isUnresolved !== b.isUnresolved) return a.isUnresolved ? -1 : 1;
        if (b.maxSalience !== a.maxSalience) return b.maxSalience - a.maxSalience;
        if (b.latestTick !== a.latestTick) return b.latestTick - a.latestTick;
        return a.arcId.localeCompare(b.arcId);
    });

    return summaries;
}
