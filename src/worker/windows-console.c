// Win32's console queue can have pending keys even if WaitForSingleObject
// returns WAIT_TIMEOUT. Read only records already available to this sole reader.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stddef.h>

int32_t pi_read_keys(uint8_t *dst, size_t cap) {
    HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
    INPUT_RECORD records[128];
    DWORD n;
    if (!GetNumberOfConsoleInputEvents(in, &n)) return -1;
    if (!n || cap < 6) return 0; // Empty span checks availability without consuming input.
    if (n > 128) n = 128;
    if (n > cap / 6) n = (DWORD)(cap / 6);
    if (!ReadConsoleInputW(in, records, n, &n)) return -1;
    int32_t next = 0;
    for (DWORD i = 0; i < n; ++i) {
        if (records[i].EventType == WINDOW_BUFFER_SIZE_EVENT) {
            dst[next + 3] = 0xff; // Resize marker. Key modifiers occupy only five bits.
            next += 6;
            continue;
        }
        if (records[i].EventType != KEY_EVENT || !records[i].Event.KeyEvent.bKeyDown) continue;
        KEY_EVENT_RECORD k = records[i].Event.KeyEvent;
        dst[next++] = (uint8_t)k.uChar.UnicodeChar;
        dst[next++] = (uint8_t)(k.uChar.UnicodeChar >> 8);
        dst[next++] = (uint8_t)k.wVirtualKeyCode;
        dst[next++] = (uint8_t)(k.dwControlKeyState & 31);
        dst[next++] = (uint8_t)k.wRepeatCount;
        dst[next++] = (uint8_t)(k.wRepeatCount >> 8);
    }
    return next;
}
