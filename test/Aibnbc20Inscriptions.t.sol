// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../contracts/Aibnbc20Inscriptions.sol";

interface Vm {
    function sign(uint256 privateKey, bytes32 digest) external returns (uint8 v, bytes32 r, bytes32 s);
    function addr(uint256 privateKey) external returns (address);
    function warp(uint256 newTimestamp) external;
    function prank(address msgSender) external;
    function expectRevert(bytes calldata revertData) external;
}

contract Aibnbc20InscriptionsTest {
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    uint256 constant OPERATOR_KEY = 0xA11CE;
    address constant WALLET = 0x000000000000000000000000000000000000dEaD;
    bytes32 constant XHASH = keccak256("test-x-account");

    Aibnbc20Inscriptions token;
    uint256 public deployGasUsed;

    function setUp() public {
        uint256 g0 = gasleft();
        token = new Aibnbc20Inscriptions(vm.addr(OPERATOR_KEY));
        deployGasUsed = g0 - gasleft();
    }

    function _voucher(uint256 id, uint256 expiry)
        internal
        pure
        returns (Aibnbc20Inscriptions.Voucher memory)
    {
        return Aibnbc20Inscriptions.Voucher({
            inscriptionId: id,
            wallet: WALLET,
            amount: 1_000 * 1e18,
            xHash: XHASH,
            expiry: expiry,
            nonce: 12345
        });
    }

    function _sign(Aibnbc20Inscriptions.Voucher memory v, uint256 key)
        internal
        returns (bytes memory)
    {
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(key, token.voucherDigest(v));
        return abi.encodePacked(r, s, vv);
    }

    function testDeployGasLogged() public view {
        require(deployGasUsed > 0, "deploy gas not measured");
    }

    function testClaimWithVoucher() public {
        Aibnbc20Inscriptions.Voucher memory v = _voucher(0, block.timestamp + 1 days);
        uint256 claimed = token.claimWithVoucher(v, _sign(v, OPERATOR_KEY));
        require(claimed == 1_000 * 1e18, "claimed amount");
        require(token.balanceOf(WALLET) == 1_000 * 1e18, "balance");
        require(token.totalSupply() == 1_000 * 1e18, "supply");
        require(token.totalInscribed() == 1, "inscribed count");
        require(token.inscriptionSettled(0), "settled flag");
        require(token.inscribedByXHash(XHASH) == 1, "xHash count");
    }

    function testDoubleClaimReverts() public {
        Aibnbc20Inscriptions.Voucher memory v = _voucher(1, block.timestamp + 1 days);
        bytes memory sig = _sign(v, OPERATOR_KEY);
        token.claimWithVoucher(v, sig);
        vm.expectRevert(bytes("already settled"));
        token.claimWithVoucher(v, sig);
    }

    function testWrongSignerReverts() public {
        Aibnbc20Inscriptions.Voucher memory v = _voucher(2, block.timestamp + 1 days);
        bytes memory sig = _sign(v, 0xBAD);
        vm.expectRevert(bytes("bad signature"));
        token.claimWithVoucher(v, sig);
    }

    function testTamperedWalletReverts() public {
        Aibnbc20Inscriptions.Voucher memory v = _voucher(3, block.timestamp + 1 days);
        bytes memory sig = _sign(v, OPERATOR_KEY);
        v.wallet = address(0xBEEF);
        vm.expectRevert(bytes("bad signature"));
        token.claimWithVoucher(v, sig);
    }

    function testExpiredVoucherReverts() public {
        Aibnbc20Inscriptions.Voucher memory v = _voucher(4, block.timestamp + 1 hours);
        bytes memory sig = _sign(v, OPERATOR_KEY);
        vm.warp(block.timestamp + 2 hours);
        vm.expectRevert(bytes("voucher expired"));
        token.claimWithVoucher(v, sig);
    }

    function testPausedReverts() public {
        Aibnbc20Inscriptions.Voucher memory v = _voucher(5, block.timestamp + 1 days);
        bytes memory sig = _sign(v, OPERATOR_KEY);
        token.setPaused(true);
        vm.expectRevert(bytes("paused"));
        token.claimWithVoucher(v, sig);
    }

    function testOperatorRotationInvalidatesOldVouchers() public {
        Aibnbc20Inscriptions.Voucher memory v = _voucher(6, block.timestamp + 1 days);
        bytes memory sig = _sign(v, OPERATOR_KEY);
        token.setOperator(vm.addr(0xB0B));
        vm.expectRevert(bytes("bad signature"));
        token.claimWithVoucher(v, sig);
        // Re-issued with the new key it works again.
        token.claimWithVoucher(v, _sign(v, 0xB0B));
        require(token.balanceOf(WALLET) == 1_000 * 1e18, "balance after rotation");
    }

    function testRelayerPathSharesRegistry() public {
        vm.prank(vm.addr(OPERATOR_KEY));
        token.recordInscription(WALLET, XHASH, 7);
        require(token.claimable(WALLET) == 1_000 * 1e18, "claimable");
        // Same id cannot also settle via voucher.
        Aibnbc20Inscriptions.Voucher memory v = _voucher(7, block.timestamp + 1 days);
        bytes memory sig = _sign(v, OPERATOR_KEY);
        vm.expectRevert(bytes("already settled"));
        token.claimWithVoucher(v, sig);
    }

    function testIdOutOfRangeReverts() public {
        Aibnbc20Inscriptions.Voucher memory v = _voucher(21_000, block.timestamp + 1 days);
        bytes memory sig = _sign(v, OPERATOR_KEY);
        vm.expectRevert(bytes("id out of range"));
        token.claimWithVoucher(v, sig);
    }
}
