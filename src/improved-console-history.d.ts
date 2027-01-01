
interface CommandRunnable {
    name: string;
    desc: string | [cmd: string, desc: string][];
    run: (args: string[]) => void;
}

interface CommandAlias {
    name: string;
    alias: string | string[];
}

type CommandDefinition = CommandRunnable | CommandAlias;


interface RoomHistoryEntry {
    server: string;
    shard: string;
    room: string;
}

/** Persisted shard-filter state. Missing names default to enabled. */
interface ConsoleShardFilterSetting {
    disabled: string[];
}

/** One entry in the client Console.messages buffer. */
interface ConsoleLogMessage {
    text?: string;
    error: boolean;
    out?: boolean;
    in?: boolean;
    date?: Date;
    shard?: string;
}

/** A console message plus its index in the current buffer. */
interface ConsoleLogMessageRef {
    message: ConsoleLogMessage;
    index: number;
}

declare function loadHistory(): void;
declare function clearHistory(): void;
declare function loadRoomHistory(): void;
declare function clearRoomHistory(): void;