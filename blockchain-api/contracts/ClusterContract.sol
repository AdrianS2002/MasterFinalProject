// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

interface IRegisteredNode {
    function globalContract() external view returns (address);
    function worker() external view returns (address);
    function clusterContract() external view returns (address);
    function getPosition() external view returns (int[] memory);
    function personalBestScore() external view returns (int);
    function calculateFlexibilityWeight() external view returns (uint[] memory);
}
interface IGlobalContract {
    function registerWorker(address signer, address node) external;
    function iteration() external view returns (uint);
    function clusterId(address) external view returns (uint);
    function started() external view returns (bool);
    function finalized() external view returns (bool);
    function deadline() external view returns (uint);
    function reportCluster(uint round, int[] calldata weightedSums, int score, uint[] calldata totalWeights) external;

    function getBestGlobalPlan() external view returns (int[] memory);
    function frozenGlobalCost() external view returns (int);
}
contract ClusterContract {
    address public immutable administrator = msg.sender;
    uint public submitted;
    uint public completedRounds;
    mapping(address => uint) public submissionRound;
    event NodeSubmitted(uint256 indexed iteration, address indexed node, uint256 clusterId);
    event ClusterAggregated(uint256 indexed iteration, uint256 indexed clusterId);

    function registerNode(address account) external {
        require(msg.sender == administrator && !globalContract.started() && !nodeResults[account].exists, "registration closed");
        IRegisteredNode node = IRegisteredNode(account);
        require(node.clusterContract() == address(this) && node.worker() != address(0), "invalid node");
        require(node.globalContract() == address(globalContract), "wrong grid");
        globalContract.registerWorker(node.worker(), account);
        int[] memory baseline = node.getPosition();
        if (numHours == 0) numHours = baseline.length;
        require(numHours > 0 && baseline.length == numHours, "invalid horizon");
        nodeResults[account] = NodeResult(baseline, node.personalBestScore(), node.calculateFlexibilityWeight(), true);
        nodeAddresses.push(account);
        emit NodeRegistered(account);
    }
    function submit(uint round, int[] calldata plan, int score) external {
        NodeResult storage result = nodeResults[msg.sender];
        require(result.exists && plan.length == numHours, "unregistered node");
        _checkRound(round);
        require(block.number <= globalContract.deadline() && submissionRound[msg.sender] != round + 1, "late or duplicate");
        submissionRound[msg.sender] = round + 1;
        result.bestPosition = plan;
        result.bestScore = score;
        emit NodeSubmitted(round, IRegisteredNode(msg.sender).worker(), globalContract.clusterId(address(this)));
        if (++submitted == nodeAddresses.length) _aggregate(round);
    }
    function _checkRound(uint round) private view {
        require(globalContract.started() && !globalContract.finalized() &&
            round == completedRounds && round == globalContract.iteration(), "inactive round");
    }
    function closeExpired(uint round) external {
        _checkRound(round);
        require(block.number > globalContract.deadline(), "before deadline");
        _aggregate(round);
    }

    // ── Storage ──────────────────────────────────────────────────────────────

    struct NodeResult {
        int[]  bestPosition;
        int    bestScore;
        uint[] flexibilityWeight;
        bool   exists;
    }

    /// @notice Parent GlobalContract reference.
    IGlobalContract public globalContract;

    /// @notice Node results keyed by node address.
    mapping(address => NodeResult) public nodeResults;
    address[] public nodeAddresses;

    /// @notice Number of time slots (set when the first worker is registered).
    uint public numHours;

    /// @notice Current iteration weighted-average plan.
    mapping(uint => int) public clusterOptimalPlan;

    /// @notice Best cluster plan seen across all iterations.
    int[] public clusterBestPlan;

    /// @notice Aggregate cost of all nodes' personal bests at the best iteration.
    int public clusterBestCost = type(int).max;

    /// @notice Timestamp of the last cluster aggregation.
    uint public lastUpdatedTimestamp;

    // ── Events ────────────────────────────────────────────────────────────────

    event NodeRegistered(address indexed node);
    event ClusterResultUpdated(address indexed node, int score);
    event ClusterPlanComputed(
        address indexed trigger,
        int[]   plan,
        uint    timestamp
    );

    // ── Constructor ───────────────────────────────────────────────────────────

    /**
     * @param _globalContract Address of the deployed GlobalContract.
     */
    constructor(address _globalContract) {
        require(_globalContract != address(0), "Invalid global contract address");
        globalContract = IGlobalContract(_globalContract);
    }

    // Missing workers retain their baseline or their last submitted personal best.
    function _aggregate(uint round) private {
        completedRounds++;
        submitted = 0;
        require(nodeAddresses.length > 0, "No nodes registered in cluster");
        require(numHours > 0, "numHours not set");

        // ── Step 1: weighted-average plan across cluster nodes ────────────────
        int[] memory weightedSums = new int[](numHours);
        uint[] memory totalWeights = new uint[](numHours);
        for (uint i = 0; i < numHours; i++) {
            int  weightedSum = 0;
            uint totalWeight = 0;
            for (uint j = 0; j < nodeAddresses.length; j++) {
                NodeResult storage nr = nodeResults[nodeAddresses[j]];
                if (nr.exists) {
                    uint wt = nr.flexibilityWeight[i];
                    require(wt <= uint(type(int).max), "weight overflow");
                    weightedSum += int(wt) * nr.bestPosition[i];
                    totalWeight += wt;
                }
            }
            weightedSums[i] = weightedSum;
            totalWeights[i] = totalWeight;
            require(totalWeight <= uint(type(int).max), "weight overflow");
            clusterOptimalPlan[i] = (totalWeight > 0)
                ? weightedSum / int(totalWeight)
                : int(5); // default fallback
        }

        // ── Step 2: sum of node personal-best scores = cluster cost ───────────
        int currentClusterCost = 0;
        for (uint j = 0; j < nodeAddresses.length; j++) {
            if (nodeResults[nodeAddresses[j]].exists) {
                currentClusterCost += nodeResults[nodeAddresses[j]].bestScore;
            }
        }

        // ── Step 3: update clusterBestPlan if improved ────────────────────────
        if (clusterBestPlan.length == 0 || currentClusterCost < clusterBestCost) {
            clusterBestCost = currentClusterCost;
            if (clusterBestPlan.length != numHours) {
                clusterBestPlan = new int[](numHours);
            }
            for (uint i = 0; i < numHours; i++) {
                clusterBestPlan[i] = clusterOptimalPlan[i];
            }
        }

        lastUpdatedTimestamp = block.timestamp;
        emit ClusterPlanComputed(msg.sender, clusterBestPlan, lastUpdatedTimestamp);

        // ── Step 4: propagate aggregated result to GlobalContract ─────────────
        emit ClusterAggregated(round, globalContract.clusterId(address(this)));
        globalContract.reportCluster(round, weightedSums, currentClusterCost, totalWeights);
    }

    // ── Read helpers ──────────────────────────────────────────────────────────

    /**
     * @notice Returns the best cluster plan for use as the PSO social (neighbourhood) guide
     *         in the velocity update of each Node.
     */
    function getClusterBestPlan() external view returns (int[] memory) {
        return clusterBestPlan;
    }

    /**
     * @notice Forwards the network-wide best plan from GlobalContract.
     *         Used by Node contracts for global-deviation penalty calculation.
     */
    function getBestGlobalPlan() external view returns (int[] memory) {
        return globalContract.getBestGlobalPlan();
    }

    /**
     * @notice Returns the timestamp of the last cluster aggregation.
     *         Nodes can use this to check whether a fresh cluster plan is available.
     */
    function getLastUpdatedTimestamp() external view returns (uint) {
        return lastUpdatedTimestamp;
    }

    /**
     * @notice Forwards the frozen global cost from GlobalContract.
     */
    function frozenGlobalCost() external view returns (int) {
        return globalContract.frozenGlobalCost();
    }

    /**
     * @notice Returns the current iteration weighted-average cluster plan as an array.
     */
    function getClusterOptimalPlanArray() external view returns (int[] memory) {
        int[] memory arr = new int[](numHours);
        for (uint i = 0; i < numHours; i++) {
            arr[i] = clusterOptimalPlan[i];
        }
        return arr;
    }

    /**
     * @notice Returns the addresses of all nodes registered in this cluster.
     */
    function getNodeAddresses() external view returns (address[] memory) {
        return nodeAddresses;
    }

    // ── Internal helpers ──────────────────────────────────────────────────────

}
