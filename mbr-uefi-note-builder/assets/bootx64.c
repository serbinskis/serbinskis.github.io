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

EFI_STATUS EFIAPI UefiMain (EFI_HANDLE ImageHandle, EFI_SYSTEM_TABLE *SystemTable)
{
    InitializeLib(ImageHandle, SystemTable);
    EFI_STATUS Status;
    UINTN Columns;
    UINTN Rows;
    UINTN Index;
    EFI_INPUT_KEY Key;

    // Check for text mode 80x25
    for (int i = 0 ; i < SystemTable->ConOut->Mode->MaxMode ; i++) {
        Status = SystemTable->ConOut->QueryMode(SystemTable->ConOut, i, &Columns, &Rows);
        if ((Status != EFI_SUCCESS) || (Columns != 80) || (Rows != 25)) { continue; }
        uefi_call_wrapper(SystemTable->ConOut->SetMode, 1, SystemTable->ConOut, i); // Set text mode 80x25
    }

    // UEFI for some reason doesn't support bright background colors 
    if (EFI_ERROR(uefi_call_wrapper(SystemTable->ConOut->SetAttribute, 2, SystemTable->ConOut, notePayload.color))) {
        uefi_call_wrapper(SystemTable->ConOut->SetAttribute, 2, SystemTable->ConOut, notePayload.color & 0x7F);
    }

    uefi_call_wrapper(SystemTable->ConOut->ClearScreen, 1, SystemTable->ConOut); // Clear screen
    uefi_call_wrapper(SystemTable->ConOut->EnableCursor, 1, SystemTable->ConOut, 0); // Hide cursor shape
    uefi_call_wrapper(SystemTable->ConOut->OutputString, 2, SystemTable->ConOut, (CHAR16 *)notePayload.text); // Output the text from the payload

    // Idle cleanly without spinning 100% CPU
    while (1) {
        uefi_call_wrapper(SystemTable->BootServices->WaitForEvent, 3, 1, &SystemTable->ConIn->WaitForKey, &Index);
        uefi_call_wrapper(SystemTable->ConIn->ReadKeyStroke, 2, SystemTable->ConIn, &Key);
    }

    return EFI_SUCCESS;
}