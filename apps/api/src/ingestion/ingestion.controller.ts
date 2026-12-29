import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { IngestRepoDto } from './dto/ingestion.dto';
import { IngestionService } from './ingestion.service';

@Controller('ingestion')
export class IngestionController {

    constructor(private readonly ingestionService: IngestionService) {}

    @Post()
    @HttpCode(202)
    async ingest(@Body() dto: IngestRepoDto) {
        return this.ingestionService.ingest(dto.url, dto.installationId);
    }
}
