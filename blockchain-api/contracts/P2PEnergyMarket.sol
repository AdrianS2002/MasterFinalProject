// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import "./ForecastRegistry.sol";

interface ITradingNode {
    function personalBestPosition(uint256 slot) external view returns (int256);
    function frozenRenewableGeneration(uint256 slot) external view returns (uint256);
}

interface ITradingGrid {
    function finalized() external view returns (bool);
}

/// One deployment represents one 24-hour delivery horizon. Quantities are hundredths
/// of a kWh and prices are bani/kWh. Matching records simulated delivery commitments.
contract P2PEnergyMarket {
    uint256 constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 public constant MAX_RESTING = 32; // per hour and side
    ForecastRegistry public immutable registry;
    IForecastGrid public immutable grid;
    mapping(address => uint256) public forecastDivisor;
    mapping(address => bytes32) public forecastHash;
    mapping(address => mapping(uint8 => uint256)) public committed;

    struct Order {
        address worker;
        uint64 remaining;
        uint64 pricePerKwh;
        uint8 slot;
        bool bid;
        bool isGreenEnergy;
    }
    uint256 public nextId = 1;
    mapping(uint256 => Order) public orders;
    mapping(uint8 => mapping(bool => uint256[])) private book;

    event ProofVerified(uint256 indexed orderId, address indexed worker, address verifier, bytes32 forecastHash);
    event OrderPlaced(uint256 indexed orderId, address indexed worker, uint8 indexed slot,
                      bool bid, uint64 quantityKwh, uint64 pricePerKwh, bool isGreenEnergy);
    event TradeExecuted(uint256 indexed bidId, uint256 indexed askId, uint8 indexed slot,
                        address buyer, address seller, uint64 quantityKwh, uint64 pricePerKwh, bool isGreenEnergy);
    event OrderCancelled(uint256 indexed orderId);

    constructor(ForecastRegistry models, address[] memory verifiers, uint8[] memory scales) {
        registry = models;
        grid = models.grid();
        require(verifiers.length > 0 && verifiers.length == scales.length, "invalid models");
        for (uint256 i; i < scales.length; ++i) {
            require(verifiers[i].code.length > 0 && scales[i] <= 64 && forecastDivisor[verifiers[i]] == 0, "invalid model");
            forecastDivisor[verifiers[i]] = 1 << scales[i];
        }
    }

    function openOrders(uint8 slot, bool bid) external view returns (uint256[] memory) {
        return book[slot][bid];
    }

    /// Conservative intersection of the forecast and scheduled energy envelopes.
    function available(address worker, uint8 slot, bool bid, uint256 fieldValue) public view returns (uint256) {
        ITradingNode node = ITradingNode(grid.nodeForWorker(worker));
        uint256 divisor = forecastDivisor[address(registry.verifierFor(address(node)))];
        require(slot < 24 && divisor != 0 && fieldValue < FIELD, "invalid forecast");
        if (fieldValue > FIELD / 2) fieldValue = 0; // signed negative consumption
        require(fieldValue <= type(uint128).max, "forecast out of range");
        int256 position = node.personalBestPosition(slot);
        uint256 planned = position > 0 ? uint256(position) * 100 : 0;
        uint256 generation = node.frozenRenewableGeneration(slot) * 100;
        uint256 numerator = fieldValue * 100;
        uint256 forecast = bid ? numerator / divisor : (numerator + divisor - 1) / divisor;
        uint256 demand = bid ? (planned < forecast ? planned : forecast) : (planned > forecast ? planned : forecast);
        uint256 limit;
        if (bid && demand > generation) limit = demand - generation;
        if (!bid && generation > demand) limit = generation - demand;
        if (!bid && position < 0 && uint256(-position) * 100 < limit) limit = uint256(-position) * 100;
        uint256 used = committed[worker][slot];
        return limit > used ? limit - used : 0;
    }

    function placeOrder(uint8 slot, bool bid, uint64 quantityKwh, uint64 pricePerKwh,
                        bool isGreenEnergy, bytes calldata proof, uint256[] calldata instances)
        external returns (uint256 id)
    {
        require(ITradingGrid(address(grid)).finalized(), "PSO unfinished");
        require(slot < 24 && quantityKwh > 0 && pricePerKwh > 0 && instances.length == 24, "invalid order");
        IForecastVerifier verifier = registry.verifierFor(grid.nodeForWorker(msg.sender));
        require(forecastDivisor[address(verifier)] != 0, "unassigned model");
        require(verifier.verifyProof(proof, instances), "invalid proof");
        bytes32 digest = keccak256(abi.encode(verifier, instances));
        require(forecastHash[msg.sender] == 0 || forecastHash[msg.sender] == digest, "forecast changed");
        require(quantityKwh <= available(msg.sender, slot, bid, instances[slot]), "insufficient energy");
        forecastHash[msg.sender] = digest;
        committed[msg.sender][slot] += quantityKwh;
        id = nextId++;
        orders[id] = Order(msg.sender, quantityKwh, pricePerKwh, slot, bid, isGreenEnergy);
        emit ProofVerified(id, msg.sender, address(verifier), digest);
        emit OrderPlaced(id, msg.sender, slot, bid, quantityKwh, pricePerKwh, isGreenEnergy);
        matchOrder(id);
        if (orders[id].remaining > 0) {
            uint256[] storage side = book[slot][bid];
            require(side.length < MAX_RESTING, "book full");
            side.push(id);
        }
    }

    function matchOrder(uint256 id) private {
        Order storage taker = orders[id];
        uint256[] storage opposite = book[taker.slot][!taker.bid];
        while (taker.remaining > 0) {
            uint256 best;
            uint256 index;
            for (uint256 i; i < opposite.length; ++i) {
                uint256 candidate = opposite[i];
                Order storage maker = orders[candidate];
                if (maker.worker == taker.worker) continue;
                if (taker.bid ? (taker.isGreenEnergy && !maker.isGreenEnergy || maker.pricePerKwh > taker.pricePerKwh)
                              : (maker.isGreenEnergy && !taker.isGreenEnergy || maker.pricePerKwh < taker.pricePerKwh)) continue;
                uint64 bestPrice = orders[best].pricePerKwh;
                if (best == 0 || (taker.bid ? maker.pricePerKwh < bestPrice : maker.pricePerKwh > bestPrice)
                    || (maker.pricePerKwh == bestPrice && candidate < best)) {
                    best = candidate;
                    index = i;
                }
            }
            if (best == 0) return;
            Order storage resting = orders[best];
            uint64 fill = taker.remaining < resting.remaining ? taker.remaining : resting.remaining;
            taker.remaining -= fill;
            resting.remaining -= fill;
            uint256 bidId = taker.bid ? id : best;
            uint256 askId = taker.bid ? best : id;
            emit TradeExecuted(bidId, askId, taker.slot, orders[bidId].worker, orders[askId].worker,
                               fill, resting.pricePerKwh, orders[askId].isGreenEnergy);
            if (resting.remaining == 0) remove(opposite, index);
        }
    }

    function cancel(uint256 id) external {
        Order storage order = orders[id];
        require(order.worker == msg.sender && order.remaining > 0, "not an open own order");
        committed[msg.sender][order.slot] -= order.remaining;
        order.remaining = 0;
        uint256[] storage side = book[order.slot][order.bid];
        for (uint256 i; i < side.length; ++i) {
            if (side[i] == id) { remove(side, i); break; }
        }
        emit OrderCancelled(id);
    }

    function remove(uint256[] storage side, uint256 index) private {
        side[index] = side[side.length - 1];
        side.pop();
    }
}
