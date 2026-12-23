// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title Aibnbc20Inscriptions — Aibnbc20 AI inscriptions, voucher-claim BEP-20
/// @notice MVP design (not audited, not deployed).
///
/// Model (voucher-claim, operator pays ZERO gas):
///  - Minting happens off-chain inside an AI chat via an MCP connector
///    (timed work steps, X-account gate, daily/batch limits on the server).
///  - When an inscription completes, the server signs an EIP-712 Voucher
///    (inscriptionId, wallet, amount, xHash, expiry, nonce) with the
///    operator signer key. Signing is off-chain and free.
///  - The user submits claimWithVoucher(voucher, signature) and pays their
///    own BNB gas (~cents). The contract verifies the operator signature,
///    that the inscription id was never claimed/recorded, the supply caps
///    and the per-xHash cap, then mints 1,000 aibnbc BEP-20 to the wallet.
///  - Hard caps on-chain: 21,000 inscriptions / 21,000,000 aibnbc, plus a
///    per-xHash lifetime cap. xHash = keccak256(X account id); the handle
///    itself is never stored on-chain.
///
/// Optional relayer path (documented, NOT the default): the operator may
/// also recordInscription() completed inscriptions, creating a claimable
/// balance the user mints with claim(). That costs the operator gas per
/// record, so with ~zero capital the voucher path is the default. Both
/// paths share the same inscription-id registry, so an id can settle
/// exactly once across either path.
///
/// Centralization disclosure: the operator signer key can authorize
/// vouchers/records up to the caps, and the owner can pause/rotate the
/// operator. If the signer key leaks, rotate it immediately (old vouchers
/// stop verifying) and pause if needed. Owner should be a wallet the
/// project controls directly (multisig when affordable).
contract Aibnbc20Inscriptions {
    // ---- BEP-20 metadata ----
    string public constant name = "Aibnbc20";
    string public constant symbol = "aibnbc";
    uint8 public constant decimals = 18;

    // ---- Supply parameters ----
    uint256 public constant MAX_INSCRIPTIONS = 21_000;
    uint256 public constant AMOUNT_PER_INSCRIPTION = 1_000 * 1e18;
    uint256 public constant MAX_SUPPLY = MAX_INSCRIPTIONS * AMOUNT_PER_INSCRIPTION; // 21,000,000 aibnbc

    /// @notice Lifetime inscription cap per X identity (server enforces 30/day;
    /// this is the on-chain backstop). Owner-adjustable within reason.
    uint256 public maxInscriptionsPerXHash = 300;

    // ---- Roles ----
    address public owner;
    address public operator; // voucher signer (+ optional relayer recorder)
    bool public paused;

    // ---- EIP-712 ----
    struct Voucher {
        uint256 inscriptionId;
        address wallet;
        uint256 amount;
        bytes32 xHash;
        uint256 expiry;
        uint256 nonce;
    }

    bytes32 public constant VOUCHER_TYPEHASH = keccak256(
        "Voucher(uint256 inscriptionId,address wallet,uint256 amount,bytes32 xHash,uint256 expiry,uint256 nonce)"
    );
    bytes32 private constant DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    bytes32 public immutable domainSeparator;

    // ---- State ----
    uint256 public totalInscribed; // inscriptions settled (voucher-claimed or recorded)
    uint256 public totalSupply;    // aibnbc actually minted

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => uint256) public claimable;          // relayer path only
    mapping(bytes32 => uint256) public inscribedByXHash;   // count per X identity
    mapping(uint256 => bool) public inscriptionSettled;    // id -> claimed or recorded
    mapping(uint256 => address) public inscriptionOwner;   // id -> wallet

    // ---- Events ----
    event InscriptionClaimed(uint256 indexed inscriptionId, address indexed wallet, bytes32 indexed xHash, uint256 amount);
    event InscriptionRecorded(uint256 indexed inscriptionId, address indexed to, bytes32 indexed xHash, uint256 amount);
    event Claimed(address indexed account, uint256 amount);
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner_, address indexed spender, uint256 value);
    event OperatorChanged(address indexed oldOperator, address indexed newOperator);
    event OwnershipTransferred(address indexed oldOwner, address indexed newOwner);
    event Paused(bool paused);
    event MaxPerXHashChanged(uint256 oldMax, uint256 newMax);

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    modifier onlyOperator() {
        require(msg.sender == operator, "not operator");
        _;
    }

    modifier notPaused() {
        require(!paused, "paused");
        _;
    }

    /// @param operator_ Address of the server voucher-signer key. It needs
    /// NO BNB balance for the voucher path (signing is off-chain). Only the
    /// optional relayer record path would need gas money on this address.
    constructor(address operator_) {
        require(operator_ != address(0), "operator zero");
        owner = msg.sender;
        operator = operator_;
        domainSeparator = keccak256(abi.encode(
            DOMAIN_TYPEHASH,
            keccak256(bytes("Aibnbc20")),
            keccak256(bytes("1")),
            block.chainid,
            address(this)
        ));
        emit OwnershipTransferred(address(0), msg.sender);
        emit OperatorChanged(address(0), operator_);
    }

    // ------------------------------------------------------------------
    // Voucher claim (default; user pays own gas, operator pays nothing)
    // ------------------------------------------------------------------

    /// @notice EIP-712 digest the server signs; exposed for verification.
    function voucherDigest(Voucher calldata v) public view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(
            VOUCHER_TYPEHASH, v.inscriptionId, v.wallet, v.amount, v.xHash, v.expiry, v.nonce
        ));
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }

    /// @notice Claim 1,000 aibnbc for a completed inscription with a
    /// server-signed voucher. Anyone may submit (gas payer need not be the
    /// beneficiary); tokens always go to voucher.wallet.
    function claimWithVoucher(Voucher calldata v, bytes calldata signature)
        external
        notPaused
        returns (uint256 amount)
    {
        require(v.wallet != address(0), "wallet zero");
        require(v.amount == AMOUNT_PER_INSCRIPTION, "bad amount");
        require(block.timestamp <= v.expiry, "voucher expired");
        require(_recover(voucherDigest(v), signature) == operator, "bad signature");

        _settle(v.wallet, v.xHash, v.inscriptionId);
        amount = v.amount;
        totalSupply += amount;
        require(totalSupply <= MAX_SUPPLY, "supply cap exceeded"); // belt & braces
        balanceOf[v.wallet] += amount;
        emit InscriptionClaimed(v.inscriptionId, v.wallet, v.xHash, amount);
        emit Transfer(address(0), v.wallet, amount);
    }

    function _recover(bytes32 digest, bytes calldata signature) internal pure returns (address) {
        require(signature.length == 65, "bad sig length");
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        require(v == 27 || v == 28, "bad sig v");
        // Reject malleable high-s signatures (EIP-2).
        require(uint256(s) <= 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0, "bad sig s");
        address signer = ecrecover(digest, v, r, s);
        require(signer != address(0), "bad signature");
        return signer;
    }

    // ------------------------------------------------------------------
    // Optional relayer path (operator pays gas; not the default)
    // ------------------------------------------------------------------

    /// @notice Record one completed inscription. Creates claimable balance.
    function recordInscription(address to, bytes32 xHash, uint256 inscriptionId)
        external
        onlyOperator
        notPaused
    {
        _settle(to, xHash, inscriptionId);
        claimable[to] += AMOUNT_PER_INSCRIPTION;
        emit InscriptionRecorded(inscriptionId, to, xHash, AMOUNT_PER_INSCRIPTION);
    }

    /// @notice Batch-record completed inscriptions to save relayer gas.
    function recordInscriptionsBatch(
        address[] calldata tos,
        bytes32[] calldata xHashes,
        uint256[] calldata inscriptionIds
    ) external onlyOperator notPaused {
        uint256 n = tos.length;
        require(n == xHashes.length && n == inscriptionIds.length, "length mismatch");
        require(n > 0 && n <= 200, "bad batch size");
        for (uint256 i = 0; i < n; i++) {
            _settle(tos[i], xHashes[i], inscriptionIds[i]);
            claimable[tos[i]] += AMOUNT_PER_INSCRIPTION;
            emit InscriptionRecorded(inscriptionIds[i], tos[i], xHashes[i], AMOUNT_PER_INSCRIPTION);
        }
    }

    /// @notice Mint claimable aibnbc (relayer path) to your wallet.
    function claim() external notPaused returns (uint256 amount) {
        amount = claimable[msg.sender];
        require(amount > 0, "nothing to claim");
        claimable[msg.sender] = 0;
        totalSupply += amount;
        require(totalSupply <= MAX_SUPPLY, "supply cap exceeded");
        balanceOf[msg.sender] += amount;
        emit Claimed(msg.sender, amount);
        emit Transfer(address(0), msg.sender, amount);
    }

    /// @dev Shared one-time settlement registry + caps for both paths.
    function _settle(address to, bytes32 xHash, uint256 inscriptionId) internal {
        require(to != address(0), "to zero");
        require(xHash != bytes32(0), "xHash zero");
        require(inscriptionId < MAX_INSCRIPTIONS, "id out of range");
        require(!inscriptionSettled[inscriptionId], "already settled");
        require(totalInscribed < MAX_INSCRIPTIONS, "supply cap reached");
        require(inscribedByXHash[xHash] < maxInscriptionsPerXHash, "xHash cap reached");

        inscriptionSettled[inscriptionId] = true;
        inscriptionOwner[inscriptionId] = to;
        inscribedByXHash[xHash] += 1;
        totalInscribed += 1;
    }

    // ------------------------------------------------------------------
    // BEP-20 transfers
    // ------------------------------------------------------------------

    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= value, "allowance exceeded");
        if (allowed != type(uint256).max) {
            allowance[from][msg.sender] = allowed - value;
        }
        _transfer(from, to, value);
        return true;
    }

    function _transfer(address from, address to, uint256 value) internal {
        require(to != address(0), "to zero");
        require(balanceOf[from] >= value, "insufficient balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }

    // ------------------------------------------------------------------
    // Admin
    // ------------------------------------------------------------------

    /// @notice Rotate the voucher signer. Old vouchers stop verifying
    /// immediately; the server must re-issue vouchers for unclaimed
    /// inscriptions with the new key (get_voucher tool).
    function setOperator(address newOperator) external onlyOwner {
        require(newOperator != address(0), "operator zero");
        emit OperatorChanged(operator, newOperator);
        operator = newOperator;
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit Paused(paused_);
    }

    function setMaxInscriptionsPerXHash(uint256 newMax) external onlyOwner {
        require(newMax > 0 && newMax <= MAX_INSCRIPTIONS, "bad max");
        emit MaxPerXHashChanged(maxInscriptionsPerXHash, newMax);
        maxInscriptionsPerXHash = newMax;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "owner zero");
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    // ---- Views ----
    function inscriptionsRemaining() external view returns (uint256) {
        return MAX_INSCRIPTIONS - totalInscribed;
    }
}
