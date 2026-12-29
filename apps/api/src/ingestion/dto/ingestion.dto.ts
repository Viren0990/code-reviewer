import {
  IsNotEmpty,
  IsOptional,
  IsUrl,
  IsUUID,
  Matches,
} from 'class-validator';

export class IngestRepoDto {
  @IsNotEmpty({ message: 'Repository URL is required' })
  @IsUrl(
    { protocols: ['https'], require_protocol: true },
    { message: 'Must be a valid HTTPS URL' },
  )
  @Matches(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(\.git)?$/, {
    message:
      'Must be a valid GitHub repository URL (e.g. https://github.com/owner/repo)',
  })
  url: string;

  // Dev-only: link the repo to an existing installation. Validated to the same
  // standard as the installation_id UUID column.
  @IsUUID()
  @IsOptional()
  installationId?: string;
}
