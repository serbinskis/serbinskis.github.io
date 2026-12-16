#include <Uefi.h>
#include <Library/BaseLib.h>
#include <Library/UefiLib.h>
#include <Library/UefiBootServicesTableLib.h>
#include <Library/MemoryAllocationLib.h>
#include <Library/BaseMemoryLib.h>
#include <Protocol/GraphicsOutput.h>
#include <IndustryStandard/Bmp.h>

/**
  A sample 320x200, 24-bit BMP image.
**/
unsigned char imageBmp[192054] = {
    0x42, 0x4D, 0x36, 0xEE, 0x02, 0x00
};

/**
  Converts a BMP image to a GOP Blt buffer.

  This function takes a pointer to a BMP image and translates it into a buffer
  that can be used by the Graphics Output Protocol (GOP) Blt function.

  @param  BmpImage      Pointer to the BMP image.
  @param  BmpImageSize  Size of the BMP image in bytes.
  @param  GopBlt        Pointer to a buffer to receive the GOP Blt buffer.
  @param  GopBltSize    Size of the GOP Blt buffer.
  @param  PixelHeight   Height of the image in pixels.
  @param  PixelWidth    Width of the image in pixels.

  @retval EFI_SUCCESS           The conversion was successful.
  @retval EFI_UNSUPPORTED       The BMP format is not supported.
  @retval EFI_OUT_OF_RESOURCES  Could not allocate memory for the Blt buffer.
  @retval EFI_INVALID_PARAMETER Invalid BMP header or data.
**/
EFI_STATUS ConvertBmpToGopBlt (IN VOID *BmpImage, IN UINTN BmpImageSize, IN OUT VOID **GopBlt, IN OUT UINTN *GopBltSize, OUT UINTN *PixelHeight, OUT UINTN *PixelWidth)
{
    UINT8 *Image;
    UINT8 *ImageHeader;
    BMP_IMAGE_HEADER *BmpHeader;
    BMP_COLOR_MAP *BmpColorMap;
    EFI_GRAPHICS_OUTPUT_BLT_PIXEL *BltBuffer;
    EFI_GRAPHICS_OUTPUT_BLT_PIXEL *Blt;
    UINT64 BltBufferSize;
    UINTN Height;
    UINTN Width;
    UINTN ImageIndex;
    BOOLEAN IsAllocated;

    if (BmpImage == NULL || GopBlt == NULL || GopBltSize == NULL || PixelHeight == NULL || PixelWidth == NULL) { return EFI_INVALID_PARAMETER; }
    if (sizeof(BMP_IMAGE_HEADER) > BmpImageSize) { return EFI_INVALID_PARAMETER; }

    BmpHeader = (BMP_IMAGE_HEADER *)BmpImage;
    if (BmpHeader->CharB != 'B' || BmpHeader->CharM != 'M') { return EFI_UNSUPPORTED; }

    // Only support BITMAPINFOHEADER format.
    if (BmpHeader->HeaderSize != sizeof(BMP_IMAGE_HEADER) - OFFSET_OF(BMP_IMAGE_HEADER, HeaderSize)) {
        return EFI_UNSUPPORTED;
    }

    // Only support uncompressed BMP format.
    if (BmpHeader->CompressionType != 0) { return EFI_UNSUPPORTED; }

    // Verify that the BMP image data is within the provided buffer.
    if (BmpHeader->ImageOffset >= BmpImageSize) { return EFI_INVALID_PARAMETER; }

    if (BmpHeader->Size != BmpImageSize) {
        // Note: Some tools may not set this value correctly.
        // It's a good check but can sometimes be ignored if you trust the source.
    }

    *PixelWidth = BmpHeader->PixelWidth;
    *PixelHeight = BmpHeader->PixelHeight;

    // Calculate the buffer size needed for the GOP Blt buffer.
    BltBufferSize = MultU64x32((UINT64)*PixelWidth, *PixelHeight);
    if (BltBufferSize > (((UINTN) -1) / sizeof(EFI_GRAPHICS_OUTPUT_BLT_PIXEL))) {
        return EFI_UNSUPPORTED; // Buffer size would overflow.
    }
    BltBufferSize *= sizeof(EFI_GRAPHICS_OUTPUT_BLT_PIXEL);

    IsAllocated = FALSE;
    if (*GopBlt == NULL) {
        *GopBltSize = (UINTN)BltBufferSize;
        *GopBlt = AllocatePool(*GopBltSize);
        IsAllocated = TRUE;
        if (*GopBlt == NULL) { return EFI_OUT_OF_RESOURCES; }
    } else {
        if (*GopBltSize < (UINTN)BltBufferSize) {
            *GopBltSize = (UINTN)BltBufferSize;
            return EFI_BUFFER_TOO_SMALL;
        }
    }

    // Convert the BMP image to the GOP Blt format.
    Image = (UINT8 *)BmpImage + BmpHeader->ImageOffset;
    ImageHeader = Image;
    BltBuffer = *GopBlt;
    BmpColorMap = (BMP_COLOR_MAP *)((UINT8 *)BmpImage + sizeof(BMP_IMAGE_HEADER));

    for (Height = 0; Height < *PixelHeight; Height++) {
        Blt = &BltBuffer[(*PixelHeight - 1 - Height) * *PixelWidth];
        for (Width = 0; Width < *PixelWidth; Width++) {
            switch (BmpHeader->BitPerPixel) {
                case 1: break; // Not implemented in this example
                case 4: break; // 4-bits per pixel
                case 8: // 8-bits per pixel
                    Blt->Red = BmpColorMap[*Image].Red;
                    Blt->Green = BmpColorMap[*Image].Green;
                    Blt->Blue = BmpColorMap[*Image].Blue;
                    Blt->Reserved = 0;
                    Image++;
                    Blt++;
                    break;
                case 24: // 24-bits per pixel
                    Blt->Blue = *Image++;
                    Blt->Green = *Image++;
                    Blt->Red = *Image++;
                    Blt->Reserved = 0;
                    Blt++;
                    break;
                default:
                    if (IsAllocated) {
                        FreePool(*GopBlt);
                        *GopBlt = NULL;
                    }
                    return EFI_UNSUPPORTED;
            }
        }

        // Align to a 4-byte boundary.
        ImageIndex = (UINTN)(Image - ImageHeader);
        if ((ImageIndex % 4) != 0) { Image += (4 - (ImageIndex % 4)); }
    }

    return EFI_SUCCESS;
}

/**
  Scales a GOP Blt buffer to a new size using nearest-neighbor algorithm.

  @param  OriginalBlt    Pointer to the source GOP Blt buffer.
  @param  OriginalWidth  Width of the source buffer.
  @param  OriginalHeight Height of the source buffer.
  @param  NewWidth       Width of the new, scaled buffer.
  @param  NewHeight      Height of the new, scaled buffer.
  @param  NewBlt         A pointer to receive the newly allocated and scaled buffer.

  @retval EFI_SUCCESS           The scaling was successful.
  @retval EFI_OUT_OF_RESOURCES  Could not allocate memory for the new buffer.
  @retval EFI_INVALID_PARAMETER A parameter was invalid.
**/
EFI_STATUS ScaleGopBlt (
    IN  EFI_GRAPHICS_OUTPUT_BLT_PIXEL *OriginalBlt,
    IN  UINTN                         OriginalWidth,
    IN  UINTN                         OriginalHeight,
    IN  UINTN                         NewWidth,
    IN  UINTN                         NewHeight,
    OUT EFI_GRAPHICS_OUTPUT_BLT_PIXEL **NewBlt
    )
{
    EFI_GRAPHICS_OUTPUT_BLT_PIXEL *ScaledBuffer;
    UINTN                         ScaledBltSize;
    UINTN                         x, y;
    UINTN                         orig_x, orig_y;

    if (OriginalBlt == NULL || NewBlt == NULL || OriginalWidth == 0 || OriginalHeight == 0 || NewWidth == 0 || NewHeight == 0) {
        return EFI_INVALID_PARAMETER;
    }

    // Allocate memory for the new, scaled buffer
    ScaledBltSize = NewWidth * NewHeight * sizeof(EFI_GRAPHICS_OUTPUT_BLT_PIXEL);
    ScaledBuffer = AllocatePool(ScaledBltSize);
    if (ScaledBuffer == NULL) { return EFI_OUT_OF_RESOURCES; }

    // Loop through each pixel of the NEW buffer
    for (y = 0; y < NewHeight; y++) {
        for (x = 0; x < NewWidth; x++) {
            // Find the corresponding pixel in the ORIGINAL buffer (nearest-neighbor)
            // We use integer arithmetic to avoid floating point math.
            orig_x = (x * OriginalWidth) / NewWidth;
            orig_y = (y * OriginalHeight) / NewHeight;

            // Copy the pixel from the original buffer to the new buffer
            ScaledBuffer[y * NewWidth + x] = OriginalBlt[orig_y * OriginalWidth + orig_x];
        }
    }

    *NewBlt = ScaledBuffer;
    return EFI_SUCCESS;
}

/**
  The user Entry Point for Application. The user code starts with this function
  as the real entry point for the application.

  @param[in] ImageHandle    The firmware allocated handle for the EFI image.
  @param[in] SystemTable    A pointer to the EFI System Table.

  @retval EFI_SUCCESS       The entry point is executed successfully.
  @retval other             Some error occurs when executing this entry point.
**/
EFI_STATUS EFIAPI UefiMain (IN EFI_HANDLE ImageHandle, IN EFI_SYSTEM_TABLE *SystemTable)
{
    EFI_STATUS Status;
    EFI_GRAPHICS_OUTPUT_PROTOCOL *GraphicsOutput = NULL;
    VOID *BltBuffer = NULL;
    UINTN BltSize, Height, Width;
    UINTN CoordinateX, CoordinateY;
    VOID *ScaledBltBuffer = NULL;
    UINTN ScaledWidth, ScaledHeight;
    
    UINTN                                 Index;
    EFI_GRAPHICS_OUTPUT_MODE_INFORMATION  *Info;
    UINTN                                 InfoSize;
    UINT32                                SuitableMode = (UINT32)-1;
    UINTN                                 BestModePixelCount = (UINTN)-1;
    UINT32                                FallbackMode = (UINT32)-1;
    UINT32                                FallbackPixelCount = 0;

    //Initialize the library before using Print() or other efilib functions.
    InitializeLib(ImageHandle, SystemTable);

    // Locate the Graphics Output Protocol.
    Status = SystemTable->BootServices->LocateProtocol(&gEfiGraphicsOutputProtocolGuid, NULL, (VOID **)&GraphicsOutput);
    if (EFI_ERROR(Status)) {
        Print(L"Failed to locate Graphics Output Protocol: %r\n", Status);
        return Status;
    }

    // Convert the BMP image to a GOP Blt buffer.
    Status = ConvertBmpToGopBlt(imageBmp, sizeof(imageBmp), &BltBuffer, &BltSize, &Height, &Width);
    if (EFI_ERROR(Status)) {
        Print(L"Failed to convert BMP image: %r\n", Status);
        return Status;
    }

    // Iterate through all available graphics modes.
    for (Index = 0; Index < GraphicsOutput->Mode->MaxMode; Index++) {
        Status = GraphicsOutput->QueryMode(GraphicsOutput, Index, &InfoSize, &Info);
        if (EFI_ERROR(Status)) { continue; }

        UINT32 Width = Info->HorizontalResolution;
        UINT32 Height = Info->VerticalResolution;
        UINT32 PixelCount = Width * Height;

        // Track the best available fallback mode.
        // Prefer the mode with the largest resolution.
        if (PixelCount > FallbackPixelCount) {
            FallbackPixelCount = PixelCount;
            FallbackMode = (UINT32)Index;
        }

        // Priority 1: Exact 320x200 match.
        if (Width == 320 && Height == 200) {
            SuitableMode = (UINT32)Index;
            FreePool(Info);
            break;
        }

        // Priority 2: Smallest mode that meets 320x200.
        if (Width >= 320 && Height >= 200) {
            if (SuitableMode == (UINT32)-1 ||
                PixelCount < BestModePixelCount) {
                SuitableMode = (UINT32)Index;
                BestModePixelCount = PixelCount;
            }
        }

        FreePool(Info);
    }

    // Priority 3: No suitable mode found, use the best available mode.
    if (SuitableMode == (UINT32)-1) { SuitableMode = FallbackMode; }

    // Check if a suitable mode was found.
    if (SuitableMode == (UINT32)-1) {
        Print(L"No video mode found with resolution >= 320x200.\n");
        if (BltBuffer != NULL) { FreePool(BltBuffer); }
        return EFI_UNSUPPORTED;
    }

    // Set the found video mode.
    Status = GraphicsOutput->SetMode(GraphicsOutput, SuitableMode);
    if (EFI_ERROR(Status)) {
        Print(L"Failed to set video mode %d: %r\n", SuitableMode, Status);
        if (BltBuffer != NULL) { FreePool(BltBuffer); }
        return Status;
    }

    // Calculate the new dimensions while maintaining aspect ratio based on width.
    ScaledWidth = GraphicsOutput->Mode->Info->HorizontalResolution;
    ScaledHeight = (Height * ScaledWidth) / Width;

    // What if the scaled height is too big for the screen? Recalculate based on height.
    if (ScaledHeight > GraphicsOutput->Mode->Info->VerticalResolution) {
        ScaledHeight = GraphicsOutput->Mode->Info->VerticalResolution;
        ScaledWidth = (Width * ScaledHeight) / Height;
    }

    // Call our new function to scale the image buffer
    Status = ScaleGopBlt(BltBuffer, Width, Height, ScaledWidth, ScaledHeight, (EFI_GRAPHICS_OUTPUT_BLT_PIXEL **)&ScaledBltBuffer);
    
    // We no longer need the original, un-scaled buffer, so free it.
    FreePool(BltBuffer);
    BltBuffer = NULL; // Avoid dangling pointer

    if (EFI_ERROR(Status)) {
        Print(L"Failed to scale the image buffer: %r\n", Status);
        return Status;
    }

    // Calculate the coordinates to center the scaled image.
    CoordinateX = (GraphicsOutput->Mode->Info->HorizontalResolution - ScaledWidth) / 2;
    CoordinateY = (GraphicsOutput->Mode->Info->VerticalResolution - ScaledHeight) / 2;

    // Clear the screen first.
    EFI_GRAPHICS_OUTPUT_BLT_PIXEL Black = {0, 0, 0, 0};
    GraphicsOutput->Blt(GraphicsOutput, &Black, EfiBltVideoFill, 0, 0, 0, 0,
        GraphicsOutput->Mode->Info->HorizontalResolution,
        GraphicsOutput->Mode->Info->VerticalResolution, 0
    );

    // Draw the image to the screen.
    Status = GraphicsOutput->Blt(GraphicsOutput,
        (EFI_GRAPHICS_OUTPUT_BLT_PIXEL *)ScaledBltBuffer,
        EfiBltBufferToVideo, 0, 0,
        CoordinateX, CoordinateY,
        ScaledWidth, ScaledHeight,
        0
    );

    if (EFI_ERROR(Status)) {
        Print(L"Failed to draw image to screen: %r\n", Status);
    }

    // Halt by infinitely waiting for keypress.
    while(TRUE) {
        EFI_INPUT_KEY Key;
        while (SystemTable->ConIn->ReadKeyStroke(SystemTable->ConIn, &Key) == EFI_NOT_READY);
    }

    // Free the allocated buffer before exiting.
    if (BltBuffer != NULL) { FreePool(BltBuffer); }
    return EFI_SUCCESS;
}