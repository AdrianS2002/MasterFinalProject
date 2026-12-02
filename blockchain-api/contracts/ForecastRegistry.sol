// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

interface IForecastGrid {
    function administrator() external view returns (address);
    function nodeForWorker(address signer) external view returns (address);
}

interface IForecastVerifier {
    function verifyProof(bytes calldata proof, uint256[] calldata instances) external view returns (bool);
}

/// @notice Each registered grid worker publishes public field elements under its assigned cluster model.
contract ForecastRegistry {
    IForecastGrid public immutable grid;
    mapping(address node => IForecastVerifier) public verifierFor;
    mapping(address node => bytes32) public latestForecastHash;

    event ModelAssigned(address indexed node, address indexed verifier);
    event ForecastVerified(address indexed node, address indexed verifier, uint256[] forecast);

    constructor(IForecastGrid registeredGrid) {
        grid = registeredGrid;
    }

    function assignModel(address worker, IForecastVerifier verifier) external {
        require(msg.sender == grid.administrator(), "grid administrator required");
        address node = grid.nodeForWorker(worker);
        require(node != address(0) && address(verifier).code.length > 0, "invalid registration");
        verifierFor[node] = verifier;
        delete latestForecastHash[node];
        emit ModelAssigned(node, address(verifier));
    }

    function publish(bytes calldata proof, uint256[] calldata forecast) external {
        address node = grid.nodeForWorker(msg.sender);
        IForecastVerifier verifier = verifierFor[node];
        require(node != address(0) && address(verifier) != address(0), "unassigned worker");
        require(forecast.length == 24, "24 forecast hours required");
        require(verifier.verifyProof(proof, forecast), "invalid forecast proof");
        latestForecastHash[node] = keccak256(abi.encode(address(verifier), forecast));
        emit ForecastVerified(node, address(verifier), forecast);
    }
}
