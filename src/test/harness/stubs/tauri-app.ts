// `mockCommands` throws on `plugin:app|version`, and `snapshot` would then stay null for good (`MachineContext`).
export const getVersion = async () => '0.1.0'
