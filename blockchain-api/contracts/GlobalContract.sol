// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;
/* CONTRACTUL GLOBAL
   Acest contract colectează rezultatele de la toate nodurile, stocate într-un mapping,
   și calculează planul optim global folosind un mapping (cheia fiind ora din zi).
   Astfel se elimină necesitatea de a gestiona explicit matrice 2D.
*/

/* INTERFAȚĂ PENTRU GLOBAL CONTRACT */
interface GlobalContractInterface {
    function updateNodeResult(
        int[] calldata newPosition,
        int newScore,
        uint[] calldata newFlexibilityWeight
    ) external;
    function getGlobalOptimalPlanArray() external view returns (int[] memory);
    function getLastUpdatedTimestamp() external view returns (uint);
    function getBestGlobalPlan() external view returns (int[] memory);
    function frozenGlobalCost() external view returns (int);
}

interface IRegisteredCluster {
    function globalContract() external view returns (address);
    function numHours() external view returns (uint);
}
contract GlobalContract {
    address public immutable administrator = msg.sender;
    uint public iteration;
    uint public maxIterations;
    uint public timeoutBlocks;
    uint public deadline;
    uint public reports;
    bool public started;
    address[] public clusters;
    mapping(address => uint) public clusterId;
    mapping(address => uint) private reportedRound;
    mapping(address => bool) public flatReporter;

    event IterationStarted(uint256 indexed iteration, uint256[] globalReferenceSchedule);
    event GlobalPlanUpdated(uint256 indexed iteration, uint256 bestGlobalCost);

    mapping(address => address) public nodeForWorker;

    function registerWorker(address signer, address node) external {
        require(isCluster[msg.sender] && !started && nodeForWorker[signer] == address(0), "duplicate or invalid worker");
        nodeForWorker[signer] = node;
    }

    function registerFlatReporter(address reporter) external {
        require(msg.sender == administrator && clusters.length == 0, "registration closed");
        flatReporter[reporter] = true;
    }
    function registerCluster(address cluster) external {
        require(msg.sender == administrator && !started && !finalized && nodeAddresses.length == 0, "registration closed");
        require(!isCluster[cluster] && IRegisteredCluster(cluster).globalContract() == address(this), "invalid cluster");
        clusters.push(cluster);
        clusterId[cluster] = clusters.length;
        isCluster[cluster] = true;
        emit ClusterRegistered(cluster);
    }
    function configureRounds(uint rounds, uint blocksPerRound) external {
        require(msg.sender == administrator && !started && rounds > 0 && blocksPerRound > 0, "invalid configuration");
        maxIterations = rounds;
        timeoutBlocks = blocksPerRound;
    }
    function startOptimization() external {
        require(msg.sender == administrator && !started && clusters.length > 0 && maxIterations > 0, "cannot start");
        numHours = IRegisteredCluster(clusters[0]).numHours();
        require(numHours > 0, "empty cluster");
        for (uint i = 1; i < clusters.length; ++i)
            require(IRegisteredCluster(clusters[i]).numHours() == numHours, "cluster horizon");
        started = true;
        _startRound();
    }
    function _startRound() private {
        deadline = block.number + timeoutBlocks;
        uint[] memory ref = new uint[](numHours);
        for (uint i = 0; i < bestGlobalPlan.length; ++i) ref[i] = uint(bestGlobalPlan[i]);
        emit IterationStarted(iteration, ref);
    }
    function reportCluster(uint round, int[] calldata weightedSums, int score, uint[] calldata totalWeights) external {
        require(started && !finalized && round == iteration && isCluster[msg.sender], "invalid report");
        require(reportedRound[msg.sender] != round + 1, "duplicate report");
        reportedRound[msg.sender] = round + 1;
        _store(weightedSums, score, totalWeights);
        if (++reports == clusters.length) {
            _aggregate();
            emit GlobalPlanUpdated(round, uint(bestGlobalCost));
            reports = 0;
            if (round + 1 == maxIterations) {
                finalized = true;
                frozenGlobalCost = bestGlobalCost;
            } else {
                ++iteration;
                _startRound();
            }
        }
    }
    struct NodeResult {
        // Cluster reports store unrounded weighted sums in this field.
        int[] bestPosition;
        int bestScore;
        uint[] flexibilityWeight;
        bool exists;
    }

    // Mapping de la adresa nodului la rezultatul său
    mapping(address => NodeResult) public nodeResults;
    // Lista adreselor nodurilor înregistrate
    address[] public nodeAddresses;

    // ── Cluster registry ────────────────────────────────────────────────────
    // Cluster entries carry raw weighted sums; flat entries carry individual positions.
    mapping(address => bool) public isCluster;
    // Mapping de la oră (index) la valoarea optimă agregată (planul global)
    mapping(uint => int) public globalOptimalPlan;
    // Numărul de ore pentru care se definește planul (ex.: 24)
    uint public numHours;

    // Variabile noi pentru stocarea celui mai bun rezultat global
    int public bestGlobalCost = type(int).max;
    int[] public bestGlobalPlan;

    int public frozenGlobalCost;
    uint public lastUpdatedTimestamp; // Momentul ultimei actualizări globale

    bool public finalized = false;

    event NodeResultUpdated(address indexed node, int bestScore);
    event GlobalPlanComputed(
        address indexed trigger,
        int[] newPlan,
        uint timestamp
    );
    /// @notice Emitted when a ClusterContract registers itself as a cluster aggregator.
    event ClusterRegistered(address indexed cluster);

    // Nodurile apelează această funcție pentru a-și transmite rezultatul optim.
    // Se folosește un mapping pentru a stoca rezultatele și o listă pentru a itera ulterior.
    function updateNodeResult(
        int[] calldata newPosition,
        int newScore,
        uint[] calldata newFlexibilityWeight
    ) external {
        require(clusters.length == 0 && flatReporter[msg.sender], "unregistered reporter");
        _store(newPosition, newScore, newFlexibilityWeight);
    }
    function _store(int[] calldata newPosition, int newScore, uint[] calldata newFlexibilityWeight) private {
        require(newPosition.length > 0 && newPosition.length == newFlexibilityWeight.length, "invalid vector");
        if (!nodeResults[msg.sender].exists) {
            nodeResults[msg.sender] = NodeResult(
                newPosition,
                newScore,
                newFlexibilityWeight,
                true
            );
            nodeAddresses.push(msg.sender);
        } else {
            if (isCluster[msg.sender] || newScore < nodeResults[msg.sender].bestScore) {
                nodeResults[msg.sender].bestScore = newScore;
                nodeResults[msg.sender].bestPosition = newPosition;
                nodeResults[msg.sender]
                    .flexibilityWeight = newFlexibilityWeight;
            }
        }
        // Setează numărul de ore din planul de consum, dacă nu a fost deja stabilit.
        if (numHours == 0) {
            numHours = newPosition.length;
        } else {
            require(
                newPosition.length == numHours,
                "Dimensiune necorespunzatoare"
            );
        }
        emit NodeResultUpdated(msg.sender, newScore);
    }

    /**
     * @notice Called by a ClusterContract to declare itself as a cluster aggregator.
     *         This is optional and purely informational — it marks the caller's address
     *         in the isCluster mapping so off-chain tooling can distinguish clusters from
     *         individual nodes when reading nodeAddresses.
     *
     *         ClusterContracts should call this once after deployment.
     */


    // Returnează planul global complet sub formă de array.
    function getGlobalOptimalPlanArray() external view returns (int[] memory) {
        int[] memory copy = new int[](numHours);
        for (uint i = 0; i < numHours; i++) {
            copy[i] = globalOptimalPlan[i];
        }
        return copy;
    }

    // Calculează planul global optim. Pentru fiecare oră, se calculează media planurilor
    // optime ale nodurilor și se stochează în mapping-ul globalOptimalPlan.
    function computeGlobalOptimalPlan() public {
        require(clusters.length == 0, "automatic aggregation");
        _aggregate();
    }
    function _aggregate() private {
        require(nodeAddresses.length > 0, "Niciun nod inregistrat");
        require(numHours > 0, "numHours nu este setat");

        // Calculul planului global curent ca medie ponderată
        for (uint i = 0; i < numHours; i++) {
            int weightedSum = 0;
            uint totalWeight = 0;
            for (uint j = 0; j < nodeAddresses.length; j++) {
                address reporter = nodeAddresses[j];
                NodeResult storage result = nodeResults[reporter];
                uint weight = result.flexibilityWeight[i];
                require(weight <= uint(type(int).max), "weight overflow");
                weightedSum += isCluster[reporter] ? result.bestPosition[i] : int(weight) * result.bestPosition[i];
                totalWeight += weight;
            }
            globalOptimalPlan[i] = _weightedAverage(weightedSum, totalWeight);
        }
        lastUpdatedTimestamp = block.timestamp;
        emit GlobalPlanComputed(
            msg.sender,
            this.getGlobalOptimalPlanArray(),
            lastUpdatedTimestamp
        );

        // Calculează costul total curent al rețelei (suma costurilor minime ale nodurilor)
        int currentNetworkCost = 0;
        for (uint j = 0; j < nodeAddresses.length; j++) {
            if (nodeResults[nodeAddresses[j]].exists) {
                currentNetworkCost += nodeResults[nodeAddresses[j]].bestScore;
            }
        }

        // Actualizează bestGlobalPlan doar dacă s-a găsit un cost mai mic
        if (bestGlobalPlan.length == 0 || currentNetworkCost < bestGlobalCost) {
            bestGlobalCost = currentNetworkCost;
            if (bestGlobalPlan.length != numHours) {
                bestGlobalPlan = new int[](numHours);
            }
            for (uint i = 0; i < numHours; i++) {
                bestGlobalPlan[i] = globalOptimalPlan[i];
            }
        }
    }

    // Funcția pentru a "îngheța" soluția finală
    function finalizePlan() external {
        require(msg.sender == administrator && clusters.length == 0, "automatic finalization");
        finalized = true;
        frozenGlobalCost = bestGlobalCost;
    }
    // Returnează valoarea planului global pentru o anumită oră.
    function getGlobalOptimalPlanHour(uint hour) external view returns (int) {
        require(hour < numHours, "Ora in afara intervalului");
        return globalOptimalPlan[hour];
    }

    function getBestGlobalPlan() external view returns (int[] memory) {
        return bestGlobalPlan;
    }

    function getBestPosition(address _node) public view returns (int[] memory) {
        NodeResult storage result = nodeResults[_node];
        int[] memory plan = result.bestPosition;
        if (isCluster[_node]) {
            for (uint i = 0; i < plan.length; ++i)
                plan[i] = _weightedAverage(plan[i], result.flexibilityWeight[i]);
        }
        return plan;
    }

    function _weightedAverage(int weightedSum, uint totalWeight) private pure returns (int) {
        require(totalWeight <= uint(type(int).max), "weight overflow");
        return totalWeight == 0 ? int(5) : weightedSum / int(totalWeight);
    }

    function getLastUpdatedTimestamp() external view returns (uint) {
        return lastUpdatedTimestamp;
    }

    function getNodeAddresses() public view returns (address[] memory) {
        return nodeAddresses;
    }
}
