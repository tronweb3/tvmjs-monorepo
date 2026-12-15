// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

// Small deterministic fixtures. This router is not Uniswap/SunSwap bytecode.
contract SoakToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    event Transfer(address indexed from, address indexed to, uint256 value);
    function mint(address to, uint256 value) external {
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }
    function approve(address to, uint256 value) external returns (bool) {
        allowance[msg.sender][to] = value;
        return true;
    }
    function transfer(address to, uint256 value) external returns (bool) {
        move(msg.sender, to, value);
        return true;
    }
    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= value, "allowance");
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - value;
        move(from, to, value);
        return true;
    }
    function move(address from, address to, uint256 value) internal {
        require(balanceOf[from] >= value, "balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}

contract SoakRouter {
    SoakToken constant A = SoakToken(address(0x101));
    SoakToken constant B = SoakToken(address(0x102));
    uint256 public reserveA;
    uint256 public reserveB;
    function swap(uint256 amount) external returns (uint256 output) {
        uint256 a = reserveA == 0 ? 1000000000 : reserveA;
        uint256 b = reserveB == 0 ? 1000000000 : reserveB;
        output = amount * 997 * b / (a * 1000 + amount * 997);
        reserveA = a + amount;
        reserveB = b - output;
        require(A.transferFrom(msg.sender, address(this), amount));
        require(B.transfer(msg.sender, output));
    }
    function writeMany(uint256 seed) external {
        for (uint256 i = 0; i < 16; i++) {
            bytes32 key = keccak256(abi.encode(seed % 64, i));
            assembly { sstore(key, seed) }
        }
    }
    function deepRevert(uint256 depth) external {
        if (depth > 0) this.deepRevert(depth - 1);
        else revert("soak nested revert");
    }
}
