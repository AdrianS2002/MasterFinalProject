CREATE TABLE IF NOT EXISTS trading_policies (
    contract_id INT NOT NULL,
    user_id INT NOT NULL,
    policy_text VARCHAR(2000) NOT NULL,
    reserve_pct TINYINT UNSIGNED NOT NULL,
    min_sell_bani INT UNSIGNED NOT NULL,
    max_buy_bani INT UNSIGNED NOT NULL,
    green_only BOOLEAN NOT NULL,
    PRIMARY KEY (contract_id, user_id),
    FOREIGN KEY (contract_id) REFERENCES contracts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS trading_logs (
    id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
    market CHAR(42) NOT NULL,
    contract_id INT NOT NULL,
    user_id INT NOT NULL,
    request_id CHAR(36) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    detail JSON NOT NULL,
    UNIQUE KEY (market, contract_id, user_id, request_id),
    INDEX (market, contract_id, user_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
