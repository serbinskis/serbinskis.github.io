#include <efi.h>
#include <efilib.h>

#pragma pack(push, 1)
static volatile struct {
    unsigned char magic[8];
    unsigned char color;
    unsigned char reserved;
    CHAR16 text[3001];
} notePayload = {
    { 'U', 'E', 'F', 'I', 'N', 'O', 'T', 'E' },
    0x0F,
    0,
    L""
};
#pragma pack(pop)

EFI_STATUS EFIAPI UefiMain(EFI_HANDLE ImageHandle, EFI_SYSTEM_TABLE *SystemTable)
{
    (void)ImageHandle;

    EFI_STATUS Status;
    UINTN Columns, Rows;
    UINTN Index;
    EFI_INPUT_KEY Key;

    // Switch to 80x25 text mode if available
    if (SystemTable->ConOut && SystemTable->ConOut->Mode) {
        for (INT32 i = 0; i < SystemTable->ConOut->Mode->MaxMode; i++) {
            Status = SystemTable->ConOut->QueryMode(SystemTable->ConOut, i, &Columns, &Rows);
            if (Status != EFI_SUCCESS || Columns != 80 || Rows != 25) { continue; }
            SystemTable->ConOut->SetMode(SystemTable->ConOut, i);
        }
    }

    // UEFI does not always support bright background colors (bit 7)
    if (EFI_ERROR(SystemTable->ConOut->SetAttribute(SystemTable->ConOut, notePayload.color))) {
        SystemTable->ConOut->SetAttribute(SystemTable->ConOut, notePayload.color & 0x7F);
    }

    SystemTable->ConOut->ClearScreen(SystemTable->ConOut);
    SystemTable->ConOut->EnableCursor(SystemTable->ConOut, FALSE);
    SystemTable->ConOut->OutputString(SystemTable->ConOut, (CHAR16 *)notePayload.text);

    // Idle cleanly without spinning 100% CPU
    while (1) {
        if (SystemTable->ConIn && SystemTable->ConIn->WaitForKey) {
            SystemTable->BootServices->WaitForEvent(1, &SystemTable->ConIn->WaitForKey, &Index);
            SystemTable->ConIn->ReadKeyStroke(SystemTable->ConIn, &Key);
        }
    }

    return EFI_SUCCESS;
}